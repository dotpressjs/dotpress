import type { RateLimitStore } from '@dotpress/core'
import type { HandoffService } from '../accounts/handoff.js'
import { completeLogin, type LoginResult } from '../accounts/login.js'
import {
  allowedRedirect,
  assertNoSsoEnforcement,
  claimUnverifiedAccount,
  isCodeChallenge,
  normalizeEmail,
  NO_REQUEST,
  type AccountsKit,
} from '../accounts/shared.js'
import { AuthError } from '../core/errors.js'
import type { RecordEvent } from '../core/events.js'
import { keepsLoginMethod } from '../core/login-methods.js'
import type { SecretBox } from '../core/secrets.js'
import type {
  DataProvider,
  RequestMeta,
  ResolvedAuthOptions,
} from '../types.js'
import type {
  OAuthFeature,
  OAuthFlowSecrets,
  OAuthProfile,
  OAuthProviderTokens,
  StoredIdentity,
} from './types.js'

/** Context of the sealed provider tokens: they open on their identity only. */
const tokensContext = (provider: string, subject: string) =>
  `oauth.tokens:${provider}:${subject}`

/** Lifetime of a flow, between its start and its callback. */
export const OAUTH_STATE_TTL = 10 * 60

/** Where a flow ends: tokens in cookies, or a handoff code for the client. */
export type OAuthMode = 'cookie' | 'body'

/** A provider account linked to a user, as the API shows it. */
export interface IdentityInfo {
  id: string
  provider: string
  email: string | null
  createdAt: Date
  lastUsedAt: Date | null
}

/** The end of a callback. */
export type OAuthCallbackResult =
  | { intent: 'login'; mode: 'cookie'; redirectTo: string; result: LoginResult }
  | { intent: 'login'; mode: 'body'; redirectTo: string; code: string }
  | { intent: 'link'; redirectTo: string; identityId: string }

export interface OAuthService {
  /**
   * Starts a flow: the authorization URL of the provider, and the sealed
   * `state` to keep in a cookie until the callback. `redirectTo` must be
   * accepted by `redirects.allowed` (else the first allowed URL). Throws
   * `CODE_CHALLENGE_REQUIRED` in `mode: 'body'` without the `codeChallenge`
   * that `handoff.pkce` asks, or with an invalid one.
   */
  start(input: {
    provider: string
    mode: OAuthMode
    redirectTo?: string
    /** PKCE `codeChallenge` of the handoff code (`mode: 'body'`). */
    codeChallenge?: string
    /**
     * Links the provider account to this user, instead of a login. Give
     * `linkSessionId` with it.
     */
    linkUserId?: string
    /**
     * The session of `linkUserId` that starts the link: the callback
     * refuses the link with `SESSION_REVOKED` once it is revoked or ended.
     */
    linkSessionId?: string
  }): Promise<{ url: URL; state: string }>
  /**
   * Ends a flow with the callback parameters and the sealed `state`, once
   * per flow. Throws `OAUTH_STATE_INVALID` (with `redirectTo` unknown), or
   * an `OAuthCallbackError` carrying the `redirectTo` of the flow
   * (`SESSION_REVOKED` for a link whose session ended).
   */
  callback(input: {
    provider: string
    parameters: URLSearchParams
    state: string | undefined
    meta?: RequestMeta
    /** Skips the second factor while valid (`mfa.trustedDevices`). */
    trustedDeviceToken?: string
    /**
     * Called when the state does not open, is expired or was already used,
     * before `OAUTH_STATE_INVALID`: the routes count the
     * `oauth.callbackIp` limit there, so that valid flows are never
     * counted. Its errors are thrown as they are.
     */
    onInvalidState?: () => Promise<void>
  }): Promise<OAuthCallbackResult>
  readonly identities: {
    /** Provider accounts of a user, oldest first. */
    list(userId: string): Promise<IdentityInfo[]>
    /**
     * Unlinks a provider account. Throws `IDENTITY_NOT_FOUND`, or
     * `LAST_LOGIN_METHOD` for the last way to log in of the account.
     */
    unlink(input: {
      userId: string
      identityId: string
      meta?: RequestMeta
    }): Promise<void>
    /**
     * The tokens of the provider kept for an identity (`storeTokens`),
     * decrypted: `undefined` without tokens, or when they no longer open
     * (key removed from `secrets.keys`). Throws `IDENTITY_NOT_FOUND`.
     */
    tokens(input: {
      userId: string
      identityId: string
    }): Promise<OAuthProviderTokens | undefined>
  }
}

/** An error of a callback, after its state was read. */
export class OAuthCallbackError extends Error {
  constructor(
    readonly error: AuthError,
    readonly redirectTo: string
  ) {
    super(error.message)
    this.name = 'OAuthCallbackError'
  }
}

export interface OAuthKit {
  readonly accounts: AccountsKit
  readonly feature: OAuthFeature
  readonly secrets: SecretBox
  readonly handoff: HandoffService | undefined
}

/**
 * Throws `CODE_CHALLENGE_REQUIRED` when a flow that ends with a handoff
 * code lacks the PKCE `codeChallenge` that `handoff.pkce` asks, or has an
 * invalid one: checked before the redirect to the provider.
 */
export const assertHandoffChallenge = (
  settings: Pick<ResolvedAuthOptions, 'handoff'>,
  codeChallenge: string | undefined
) => {
  if (
    codeChallenge === undefined
      ? settings.handoff?.pkce === 'required'
      : !isCodeChallenge(codeChallenge)
  ) {
    throw new AuthError('CODE_CHALLENGE_REQUIRED')
  }
}

/**
 * Marks the state of a flow as used until it expires: `false` when it
 * was already used (a replayed callback).
 */
export const consumeFlowState = async (
  store: RateLimitStore,
  key: string,
  expiresAt: number
) => {
  const ttl = Math.max(1, Math.ceil(expiresAt - Date.now() / 1000))
  return (await store.increment(key, ttl)).count === 1
}

/** What the state cookie keeps. */
interface FlowState {
  /** Random ID of the flow: its callback is accepted once. */
  id: string
  provider: string
  mode: OAuthMode
  redirectTo: string
  codeChallenge: string | undefined
  /** A link: the user, and the session that started it. */
  link: { userId: string; sessionId: string } | undefined
  secrets: OAuthFlowSecrets
  /** Seconds since the epoch. */
  expiresAt: number
}

const infoOf = (identity: StoredIdentity): IdentityInfo => ({
  id: identity.id,
  provider: identity.provider,
  email: identity.email,
  createdAt: identity.createdAt,
  lastUsedAt: identity.lastUsedAt,
})

const isFlowState = (value: unknown): value is FlowState => {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Record<string, unknown>
  const secrets = state.secrets as Record<string, unknown> | undefined
  const link = state.link as Record<string, unknown> | undefined
  return (
    typeof state.id === 'string' &&
    typeof state.provider === 'string' &&
    (state.mode === 'cookie' || state.mode === 'body') &&
    typeof state.redirectTo === 'string' &&
    typeof state.expiresAt === 'number' &&
    (link === undefined ||
      (typeof link === 'object' &&
        link !== null &&
        typeof link.userId === 'string' &&
        typeof link.sessionId === 'string')) &&
    typeof secrets === 'object' &&
    secrets !== null &&
    typeof secrets.state === 'string' &&
    typeof secrets.nonce === 'string' &&
    typeof secrets.codeVerifier === 'string'
  )
}

export const createOAuthService = (kit: OAuthKit): OAuthService => {
  const { accounts, feature, secrets, handoff } = kit
  const { settings, run, runWithMessages } = accounts
  // `createAuth()` refuses oauth without rateLimits: its store keeps the
  // states already used.
  const usedStates = settings.rateLimits!.store
  const options = feature.options
  const providerIds = new Set(feature.providers.map((item) => item.id))

  const redirectUri = (provider: string) =>
    `${options.redirectBaseUrl}/oauth/${provider}/callback`

  const assertProvider = (provider: string) => {
    if (!providerIds.has(provider)) {
      throw new TypeError(`auth.oauth: unknown provider "${provider}".`)
    }
  }

  const readState = async (
    sealed: string | undefined,
    provider: string,
    onInvalidState: (() => Promise<void>) | undefined
  ) => {
    const opened =
      sealed === undefined
        ? undefined
        : await secrets.open(sealed, 'oauth.state')
    let state: unknown
    try {
      state = opened === undefined ? undefined : JSON.parse(opened)
    } catch {
      state = undefined
    }
    if (
      !isFlowState(state) ||
      state.provider !== provider ||
      state.expiresAt <= Date.now() / 1000 ||
      !(await consumeFlowState(
        usedStates,
        `oauth-state:${state.id}`,
        state.expiresAt
      ))
    ) {
      await onInvalidState?.()
      throw new AuthError('OAUTH_STATE_INVALID')
    }
    return state
  }

  /**
   * Throws `SESSION_REVOKED` when the session that started a link is
   * revoked, ended, or of another user: with the sessions store, or
   * `isSessionRevoked()`. Without either, nothing tells it.
   */
  const assertLinkSession = async (
    provider: DataProvider,
    userId: string,
    sessionId: string
  ) => {
    const stored = await provider.sessions?.find(sessionId)
    if (
      (stored &&
        (stored.revokedAt ||
          stored.userId !== userId ||
          (stored.expiresAt && stored.expiresAt.getTime() <= Date.now()))) ||
      (provider.isSessionRevoked &&
        (await provider.isSessionRevoked(sessionId)))
    ) {
      throw new AuthError('SESSION_REVOKED')
    }
  }

  const sealTokens = async (providerId: string, profile: OAuthProfile) =>
    options.storeTokens
      ? await secrets.seal(
          JSON.stringify(profile.tokens),
          tokensContext(providerId, profile.subject)
        )
      : undefined

  /** Links a provider account to a user. */
  const link = async (
    provider: DataProvider,
    record: RecordEvent,
    input: { userId: string; provider: string; profile: OAuthProfile }
  ) => {
    const created = await provider.identities!.create({
      userId: input.userId,
      provider: input.provider,
      subject: input.profile.subject,
      email: input.profile.email ?? null,
      tokens: (await sealTokens(input.provider, input.profile)) ?? null,
    })
    if (created === 'taken') throw new AuthError('IDENTITY_ALREADY_LINKED')
    await record({
      type: 'identity.linked',
      userId: input.userId,
      identityId: created.id,
      provider: input.provider,
    })
    return created.id
  }

  /** The user of a login: linked, linked by email, or signed up. */
  const userOf = async (
    providerId: string,
    profile: OAuthProfile,
    meta: RequestMeta
  ) => {
    const tokens = await sealTokens(providerId, profile)
    return runWithMessages({ meta }, async (provider, record, outbox) => {
      const identity = await provider.identities!.find({
        provider: providerId,
        subject: profile.subject,
      })
      if (identity) {
        await provider.identities!.update(identity.id, {
          lastUsedAt: new Date(),
          email: profile.email ?? null,
          ...(tokens !== undefined && { tokens }),
        })
        return identity.userId
      }
      if (!profile.email || !profile.emailVerified) {
        throw new AuthError('OAUTH_EMAIL_NOT_VERIFIED')
      }
      // Neither a link nor a sign-up for an address that logs in with SSO.
      await assertNoSsoEnforcement(settings, profile.email)
      const account = await provider.users!.findByEmail!(profile.email)
      if (account) {
        if (options.linking !== 'verified_email') {
          throw new AuthError('ACCOUNT_LINK_REQUIRED')
        }
        // The provider proved the address: an unverified account loses
        // what a pre-hijacker set before (password, sessions, passkeys,
        // linked identities, second factors, trusted devices), and its
        // owner gets the `account_claimed` notice.
        await claimUnverifiedAccount(
          accounts,
          provider,
          record,
          account,
          outbox
        )
        await link(provider, record, {
          userId: account.userId,
          provider: providerId,
          profile,
        })
        return account.userId
      }
      if (!options.signUp || settings.signUp?.mode === 'closed') {
        throw new AuthError('SIGN_UP_DISABLED')
      }
      const created = await provider.users!.create!(
        {
          email: profile.email,
          passwordHash: null,
          emailVerified: true,
          method: 'oauth',
          extra: {},
        },
        meta
      )
      await record({
        type: 'user.signed_up',
        userId: created.userId,
        method: 'oauth',
        provider: providerId,
      })
      await link(provider, record, {
        userId: created.userId,
        provider: providerId,
        profile,
      })
      return created.userId
    })
  }

  return {
    async start(input) {
      assertProvider(input.provider)
      const { linkUserId, linkSessionId } = input
      if ((linkUserId === undefined) !== (linkSessionId === undefined)) {
        throw new TypeError(
          'auth.oauth.start(): give linkUserId and linkSessionId together (the user, and the session that starts the link).'
        )
      }
      if (input.mode === 'body' && !handoff) {
        throw new TypeError(
          'auth.oauth.start(): mode "body" requires handoff (the handoff code of the callback).'
        )
      }
      const redirectTo =
        allowedRedirect(settings.redirects, input.redirectTo) ??
        settings.redirects[0]!.href
      if (input.mode === 'body') {
        assertHandoffChallenge(settings, input.codeChallenge)
      }
      const flow = feature.createSecrets()
      const state: FlowState = {
        id: crypto.randomUUID(),
        provider: input.provider,
        mode: input.mode,
        redirectTo,
        codeChallenge: input.mode === 'body' ? input.codeChallenge : undefined,
        link:
          linkUserId !== undefined && linkSessionId !== undefined
            ? { userId: linkUserId, sessionId: linkSessionId }
            : undefined,
        secrets: flow,
        expiresAt: Math.floor(Date.now() / 1000) + OAUTH_STATE_TTL,
      }
      const url = await feature.authorizationUrl({
        provider: input.provider,
        redirectUri: redirectUri(input.provider),
        secrets: flow,
      })
      return {
        url,
        state: await secrets.seal(JSON.stringify(state), 'oauth.state'),
      }
    },

    async callback(input) {
      assertProvider(input.provider)
      const state = await readState(
        input.state,
        input.provider,
        input.onInvalidState
      )
      const meta = input.meta ?? NO_REQUEST
      try {
        const profile = await feature.callback({
          provider: input.provider,
          redirectUri: redirectUri(input.provider),
          parameters: input.parameters,
          secrets: state.secrets,
        })

        if (state.link !== undefined) {
          const { userId, sessionId } = state.link
          const identityId = await run({ meta }, async (provider, record) => {
            // A link started before a remediation (password reset, logout
            // everywhere) does not end after it.
            await assertLinkSession(provider, userId, sessionId)
            const existing = await provider.identities!.find({
              provider: input.provider,
              subject: profile.subject,
            })
            if (existing && existing.userId !== userId) {
              throw new AuthError('IDENTITY_ALREADY_LINKED')
            }
            if (existing) return existing.id
            return link(provider, record, {
              userId,
              provider: input.provider,
              profile,
            })
          })
          return { intent: 'link', redirectTo: state.redirectTo, identityId }
        }

        const userId = await userOf(input.provider, profile, meta)
        const factor = {
          userId,
          clientId: meta.clientId,
          method: 'oauth' as const,
          amr: ['fed' as const],
        }
        const identifier = normalizeEmail(profile.email ?? userId)
        if (state.mode === 'body') {
          const issued = await handoff!.issue({
            ...factor,
            identifier,
            codeChallenge: state.codeChallenge,
          })
          return {
            intent: 'login',
            mode: 'body',
            redirectTo: state.redirectTo,
            code: issued.code,
          }
        }
        const result = await completeLogin(accounts, factor, {
          identifier,
          meta,
          trustedDeviceToken: input.trustedDeviceToken,
        })
        return {
          intent: 'login',
          mode: 'cookie',
          redirectTo: state.redirectTo,
          result,
        }
      } catch (error) {
        if (error instanceof AuthError) {
          throw new OAuthCallbackError(error, state.redirectTo)
        }
        throw error
      }
    },

    identities: {
      list: async (userId) =>
        (await settings.dataProvider.identities!.listByUser(userId)).map(
          infoOf
        ),

      async tokens({ userId, identityId }) {
        const identity = (
          await settings.dataProvider.identities!.listByUser(userId)
        ).find((item) => item.id === identityId)
        if (!identity) throw new AuthError('IDENTITY_NOT_FOUND')
        if (identity.tokens === null) return undefined
        const opened = await secrets.open(
          identity.tokens,
          tokensContext(identity.provider, identity.subject)
        )
        return opened === undefined
          ? undefined
          : (JSON.parse(opened) as OAuthProviderTokens)
      },

      async unlink({ userId, identityId, meta }) {
        await run({ meta }, async (provider, record) => {
          const identity = (await provider.identities!.listByUser(userId)).find(
            (item) => item.id === identityId
          )
          if (!identity) throw new AuthError('IDENTITY_NOT_FOUND')
          if (!(await keepsLoginMethod(provider, userId, { identityId }))) {
            throw new AuthError('LAST_LOGIN_METHOD')
          }
          await provider.identities!.delete(identityId)
          await record({
            type: 'identity.unlinked',
            userId,
            identityId,
            provider: identity.provider,
          })
        })
      },
    },
  }
}
