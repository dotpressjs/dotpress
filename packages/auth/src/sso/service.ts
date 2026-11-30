import type { HandoffService } from '../accounts/handoff.js'
import { completeLogin, type LoginResult } from '../accounts/login.js'
import {
  allowedRedirect,
  claimUnverifiedAccount,
  normalizeEmail,
  NO_REQUEST,
  type AccountsKit,
} from '../accounts/shared.js'
import { AuthError } from '../core/errors.js'
import type { SecretBox } from '../core/secrets.js'
import { assertHandoffChallenge, consumeFlowState } from '../oauth/service.js'
import type { AmrValue, RequestMeta } from '../types.js'
import type {
  SsoConnection,
  SsoDiscovery,
  SsoFeature,
  SsoFlow,
  SsoUrls,
} from './types.js'

/** Lifetime of a flow, between its start and its callback. */
export const SSO_STATE_TTL = 10 * 60

/** Where a flow ends: tokens in cookies, or a handoff code for the client. */
export type SsoMode = 'cookie' | 'body'

/** The end of a callback. */
export type SsoCallbackResult =
  | { mode: 'cookie'; redirectTo: string; result: LoginResult }
  | { mode: 'body'; redirectTo: string; code: string }

export interface SsoService {
  /** SSO routing of an address; `undefined` without `discover` or connection. */
  discover(email: string): Promise<SsoDiscovery | undefined>
  /**
   * Starts a flow: the URL of the IdP, the sealed `state` to keep in a
   * cookie, and the protocol of the connection. Throws
   * `SSO_NOT_CONFIGURED`, or `CODE_CHALLENGE_REQUIRED` in `mode: 'body'`
   * without the `codeChallenge` that `handoff.pkce` asks.
   */
  start(input: {
    connectionId: string
    mode: SsoMode
    redirectTo?: string
    /** PKCE `codeChallenge` of the handoff code (`mode: 'body'`). */
    codeChallenge?: string
  }): Promise<{ url: URL; state: string; protocol: SsoConnection['protocol'] }>
  /**
   * Ends a flow with the callback parameters and the sealed `state`
   * (`undefined` for an IdP-initiated SAML response), once per flow.
   * Throws `SSO_NOT_CONFIGURED`, `OAUTH_STATE_INVALID`, or an
   * `SsoCallbackError` carrying the `redirectTo` of the flow. An
   * IdP-initiated response that would end with a handoff code (cookies
   * off) is refused with `CODE_CHALLENGE_REQUIRED` under
   * `handoff.pkce: 'required'`, before it is read.
   */
  finish(input: {
    connectionId: string
    protocol: SsoConnection['protocol']
    parameters: URLSearchParams
    state: string | undefined
    meta?: RequestMeta
    /** Skips the second factor while valid (`mfa.trustedDevices`). */
    trustedDeviceToken?: string
    /**
     * Called first when the state does not open, is expired or was
     * already used (an IdP-initiated SAML response included), before the
     * connection is loaded and the response read: the routes count the
     * `sso.callbackIp` limit there, so that valid flows are never counted.
     * Its errors are thrown as they are.
     */
    onInvalidState?: () => Promise<void>
  }): Promise<SsoCallbackResult>
  /** Service provider metadata of a SAML connection. Throws `SSO_NOT_CONFIGURED`. */
  metadata(connectionId: string): Promise<string>
}

/** An error of a callback, after its state was read. */
export class SsoCallbackError extends Error {
  constructor(
    readonly error: AuthError,
    readonly redirectTo: string
  ) {
    super(error.message)
    this.name = 'SsoCallbackError'
  }
}

export interface SsoKit {
  readonly accounts: AccountsKit
  readonly feature: SsoFeature
  readonly secrets: SecretBox
  readonly handoff: HandoffService | undefined
}

/** What the state cookie keeps. */
interface FlowState {
  /** Random ID of the flow: its callback is accepted once. */
  id: string
  connectionId: string
  mode: SsoMode
  redirectTo: string
  codeChallenge: string | undefined
  flow: SsoFlow
  /** Seconds since the epoch. */
  expiresAt: number
}

const isFlowState = (value: unknown): value is FlowState => {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Record<string, unknown>
  const flow = state.flow as Record<string, unknown> | undefined
  return (
    typeof state.id === 'string' &&
    typeof state.connectionId === 'string' &&
    (state.mode === 'cookie' || state.mode === 'body') &&
    typeof state.redirectTo === 'string' &&
    typeof state.expiresAt === 'number' &&
    typeof flow === 'object' &&
    flow !== null &&
    Object.values(flow).every((item) => typeof item === 'string')
  )
}

/** The provider id of the identities of a connection. */
export const ssoProvider = (connectionId: string) => `sso:${connectionId}`

export const createSsoService = (kit: SsoKit): SsoService => {
  const { accounts, feature, secrets, handoff } = kit
  const { settings, run, runWithMessages } = accounts
  // `createAuth()` refuses sso without rateLimits: its store keeps the
  // states already used.
  const usedStates = settings.rateLimits!.store
  const { baseUrl, trustIdpMfa } = feature.options

  const urlsOf = (connection: SsoConnection): SsoUrls => {
    const base = `${baseUrl}/sso/${encodeURIComponent(connection.id)}`
    return {
      callback:
        connection.protocol === 'saml'
          ? `${base}/saml/acs`
          : `${base}/oidc/callback`,
      entityId: `${base}/saml/metadata`,
    }
  }

  const connectionOf = async (connectionId: string) => {
    const connection = await feature.findConnection(connectionId)
    if (!connection) throw new AuthError('SSO_NOT_CONFIGURED')
    return connection
  }

  const remember = async (id: string, expiresAt: Date) => {
    const store = feature.options.replayStore
    if (!store) {
      throw new TypeError(
        'createSso(): SAML needs a replay store: createSso({ replayStore }).'
      )
    }
    const ttl = Math.max(
      1,
      Math.ceil((expiresAt.getTime() - Date.now()) / 1000)
    )
    const state = await store.increment(`sso-replay:${id}`, ttl)
    return state.count === 1
  }

  const readState = async (
    sealed: string | undefined,
    connectionId: string
  ) => {
    const opened =
      sealed === undefined ? undefined : await secrets.open(sealed, 'sso.state')
    let state: unknown
    try {
      state = opened === undefined ? undefined : JSON.parse(opened)
    } catch {
      state = undefined
    }
    if (
      !isFlowState(state) ||
      state.connectionId !== connectionId ||
      state.expiresAt <= Date.now() / 1000
    ) {
      return undefined
    }
    return state
  }

  return {
    discover: async (email) => feature.discover?.(normalizeEmail(email)),

    async start(input) {
      if (input.mode === 'body' && !handoff) {
        throw new TypeError(
          'auth.sso.start(): mode "body" requires handoff (the handoff code of the callback).'
        )
      }
      const connection = await connectionOf(input.connectionId)
      const redirectTo =
        allowedRedirect(settings.redirects, input.redirectTo) ??
        settings.redirects[0]!.href
      if (input.mode === 'body') {
        assertHandoffChallenge(settings, input.codeChallenge)
      }
      const started = await feature.protocolOf(connection).start({
        connection,
        urls: urlsOf(connection),
      })
      const state: FlowState = {
        id: crypto.randomUUID(),
        connectionId: connection.id,
        mode: input.mode,
        redirectTo,
        codeChallenge: input.mode === 'body' ? input.codeChallenge : undefined,
        flow: started.flow,
        expiresAt: Math.floor(Date.now() / 1000) + SSO_STATE_TTL,
      }
      return {
        url: started.url,
        state: await secrets.seal(JSON.stringify(state), 'sso.state'),
        protocol: connection.protocol,
      }
    },

    async finish(input) {
      const opened = await readState(input.state, input.connectionId)
      const replayed =
        opened !== undefined &&
        !(await consumeFlowState(
          usedStates,
          `sso-state:${opened.id}`,
          opened.expiresAt
        ))
      const state = replayed ? undefined : opened
      if (!state) await input.onInvalidState?.()
      const connection = await connectionOf(input.connectionId)
      if (connection.protocol !== input.protocol) {
        throw new AuthError('SSO_NOT_CONFIGURED')
      }
      // Only a SAML connection that allows it accepts a response without
      // its flow: the protocol checks it. A used state is never one.
      if (replayed || (!state && connection.protocol !== 'saml')) {
        throw new AuthError('OAUTH_STATE_INVALID')
      }
      const meta = input.meta ?? NO_REQUEST
      const redirectTo = state?.redirectTo ?? settings.redirects[0]!.href
      const mode: SsoMode =
        state?.mode ?? (settings.cookies.enabled ? 'cookie' : 'body')

      try {
        if (mode === 'body' && !handoff) {
          throw new AuthError('OAUTH_STATE_INVALID')
        }
        // An IdP-initiated response has no codeChallenge: its handoff
        // code is refused before the response is read.
        if (mode === 'body' && !state) {
          assertHandoffChallenge(settings, undefined)
        }
        const profile = await feature.protocolOf(connection).finish({
          connection,
          urls: urlsOf(connection),
          parameters: input.parameters,
          flow: state?.flow,
          remember,
        })
        const provider = ssoProvider(connection.id)
        const identities = settings.dataProvider.identities!
        const identity = await identities.find({
          provider,
          subject: profile.subject,
        })
        const resolved = await feature.resolveUser({
          connection,
          profile,
          existingUserId: identity?.userId,
          provider,
        })
        const userId = resolved.userId

        await runWithMessages({ meta }, async (store, record, outbox) => {
          if (resolved.created) {
            await record({
              type: 'user.signed_up',
              userId,
              method: 'sso',
              provider,
            })
          }
          if (identity && identity.userId === userId) {
            await store.identities!.update(identity.id, {
              lastUsedAt: new Date(),
              email: profile.email ?? null,
            })
            return
          }
          // An existing account gets this IdP account: the IdP proves the
          // user, so an unverified account loses what was set before, and
          // its owner gets the `account_claimed` notice.
          if (!resolved.created) {
            const account = await store.users!.findAccount!(userId)
            if (account) {
              await claimUnverifiedAccount(
                accounts,
                store,
                record,
                account,
                outbox
              )
            }
          }
          if (identity) await store.identities!.delete(identity.id)
          const created = await store.identities!.create({
            userId,
            provider,
            subject: profile.subject,
            email: profile.email ?? null,
            tokens: null,
          })
          if (created === 'taken')
            throw new AuthError('SSO_REJECTED', {
              data: { reason: 'IDENTITY_TAKEN' },
            })
          await record({
            type: 'identity.linked',
            userId,
            identityId: created.id,
            provider,
          })
        })

        const amr: AmrValue[] =
          trustIdpMfa && profile.mfa ? ['fed', 'mfa'] : ['fed']
        const factor = {
          userId,
          clientId: meta.clientId,
          method: 'sso' as const,
          amr,
        }
        const identifier = normalizeEmail(profile.email ?? userId)
        let result: SsoCallbackResult
        if (mode === 'body') {
          const issued = await handoff!.issue({
            ...factor,
            identifier,
            codeChallenge: state?.codeChallenge,
          })
          result = { mode: 'body', redirectTo, code: issued.code }
        } else {
          result = {
            mode: 'cookie',
            redirectTo,
            result: await completeLogin(accounts, factor, {
              identifier,
              meta,
              trustedDeviceToken: input.trustedDeviceToken,
            }),
          }
        }
        await run({ meta }, (_store, record) =>
          record({
            type: 'sso.login_succeeded',
            userId,
            connectionId: connection.id,
          })
        )
        return result
      } catch (error) {
        if (error instanceof AuthError) {
          await run({ meta }, (_store, record) =>
            record({
              type: 'sso.login_failed',
              connectionId: connection.id,
              reason: error.code,
            })
          )
          throw new SsoCallbackError(error, redirectTo)
        }
        throw error
      }
    },

    async metadata(connectionId) {
      const connection = await connectionOf(connectionId)
      const protocol = feature.protocolOf(connection)
      if (connection.protocol !== 'saml' || !protocol.metadata) {
        throw new AuthError('SSO_NOT_CONFIGURED')
      }
      return protocol.metadata({ connection, urls: urlsOf(connection) })
    },
  }
}
