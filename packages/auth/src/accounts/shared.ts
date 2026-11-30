import type { DotpressRequest, Logger } from '@dotpress/core'
import { AuthError } from '../core/errors.js'
import type { RecordEvent, RunStep, StepContext } from '../core/events.js'
import type { AuthenticationFlow } from '../core/flow.js'
import { randomToken, sha256, toBase64Url } from '../core/secrets.js'
import type { SessionService } from '../core/session-service.js'
import type { InternalPasswordService } from '../password/service.js'
import type {
  AuthAccount,
  DataProvider,
  RequestMeta,
  ResolvedAuthOptions,
} from '../types.js'
import type {
  AuthMessage,
  LinkType,
  StoredVerificationToken,
  VerificationPurpose,
  VerificationTokenStore,
} from './types.js'

/** Email addresses are compared trimmed and lowercase. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase()

/** First language of an `Accept-Language` header: `fr-CA` of `fr-CA,fr;q=0.8`. */
export const localeOf = (req: DotpressRequest): string | undefined => {
  const first = req.header('accept-language')?.split(',')[0]?.split(';')[0]
  const locale = first?.trim()
  return locale && locale !== '*' ? locale : undefined
}

/** Request of an account operation. */
export interface AccountContext extends StepContext {
  /** Locale of the messages. */
  locale?: string | undefined
  /**
   * Delivers the messages after the step without waiting for them, their
   * errors logged: the routes that answer the same for every address
   * (sign-up, forgotten password) must not take longer when a message is
   * sent. Applies to `messages.timing: 'after_commit'`.
   */
  background?: boolean
}

/** Messages of a step, delivered according to `messages.timing`. */
export interface Outbox {
  add(message: AuthMessage): Promise<void>
}

/**
 * Runs a step that sends messages. With `timing: 'in_transaction'`, each
 * message is delivered inside the transaction, and an error fails the
 * step; with `'after_commit'`, they are delivered once it is committed.
 * A failed delivery throws `PROVIDER_UNAVAILABLE` (not in background).
 */
export type RunWithMessages = <T>(
  context: AccountContext,
  step: (
    provider: DataProvider,
    record: RecordEvent,
    outbox: Outbox
  ) => Promise<T>
) => Promise<T>

const deliveryFailed = (error: unknown, logger: Logger | undefined) => {
  logger?.error(
    error instanceof Error ? error : { error },
    'auth: messages.send failed'
  )
  return new AuthError('PROVIDER_UNAVAILABLE', { cause: error })
}

export const createMessageRunner = (
  settings: ResolvedAuthOptions,
  run: RunStep
): RunWithMessages => {
  return async (context, step) => {
    const { messages } = settings
    const pending: AuthMessage[] = []
    const send = (message: AuthMessage, provider: DataProvider) => {
      if (!messages) {
        throw new Error('auth: a feature sending messages needs messages.send.')
      }
      return messages.send(message, {
        provider,
        locale: context.locale,
        meta: context.meta,
      })
    }

    const result = await run(context, (provider, record) =>
      step(provider, record, {
        async add(message) {
          if (messages?.timing !== 'in_transaction') {
            pending.push(message)
            return
          }
          try {
            await send(message, provider)
          } catch (error) {
            throw deliveryFailed(error, context.logger)
          }
        },
      })
    )

    if (pending.length > 0) {
      const deliver = async () => {
        for (const message of pending) {
          await send(message, settings.dataProvider)
        }
      }
      if (context.background) {
        deliver().catch((error: unknown) =>
          deliveryFailed(error, context.logger)
        )
      } else {
        try {
          await deliver()
        } catch (error) {
          throw deliveryFailed(error, context.logger)
        }
      }
    }
    return result
  }
}

/** Default paths of the links, from `links.baseUrl`. */
const DEFAULT_PATHS: Readonly<Record<LinkType, string>> = {
  email_verification: '/verify-email',
  password_reset: '/reset-password',
  email_change: '/confirm-email-change',
  magic_link: '/magic-link',
}

/** URL of a link of a message: an app page that posts the token to the API. */
export type BuildLink = (
  type: LinkType,
  token: string,
  redirectTo: string | undefined
) => string

export const createLinkBuilder = (settings: ResolvedAuthOptions): BuildLink => {
  return (type, token, redirectTo) => {
    const links = settings.links
    if (!links) {
      throw new Error('auth: a feature sending links needs links.')
    }
    if (links.build) return links.build({ type, token, redirectTo })
    const base = links.baseUrl!.replace(/\/+$/, '')
    const url = new URL(`${base}${links.paths?.[type] ?? DEFAULT_PATHS[type]}`)
    url.searchParams.set('token', token)
    if (redirectTo !== undefined) url.searchParams.set('redirectTo', redirectTo)
    return url.href
  }
}

/**
 * Throws `SSO_REQUIRED` when the address belongs to a domain that logs in
 * with SSO (`discover` of `sso` with `enforced`).
 */
export const assertNoSsoEnforcement = async (
  settings: ResolvedAuthOptions,
  email: string
) => {
  const discovery = await settings.sso?.discover?.(email)
  if (discovery?.enforced) {
    throw new AuthError('SSO_REQUIRED', {
      data: { connectionId: discovery.connectionId },
    })
  }
}

/**
 * `redirectTo` when `redirects.allowed` accepts it: same origin, and under
 * the path of the allowed URL. Other values are dropped (open redirect).
 */
export const allowedRedirect = (
  allowed: readonly URL[],
  value: string | undefined
): string | undefined => {
  if (value === undefined) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const accepted = allowed.some((entry) => {
    if (entry.origin !== url.origin) return false
    const prefix = entry.pathname.replace(/\/+$/, '')
    return (
      prefix === '' ||
      url.pathname === prefix ||
      url.pathname.startsWith(`${prefix}/`)
    )
  })
  return accepted ? url.href : undefined
}

/** A token issued for a link, and its end. */
export interface IssuedLinkToken {
  token: string
  expiresAt: Date
}

/**
 * Stores a new single-use token: 256 random bits, stored as SHA-256. It
 * invalidates the active tokens of the same purpose, user and scope.
 */
export const issueLinkToken = async (
  store: VerificationTokenStore,
  input: {
    purpose: VerificationPurpose
    userId: string | null
    identifier: string | null
    ttl: number
    scope?: string | null
    payload?: Record<string, unknown>
  }
): Promise<IssuedLinkToken> => {
  const token = randomToken()
  const expiresAt = new Date(Date.now() + input.ttl * 1000)
  await store.create({
    purpose: input.purpose,
    tokenHash: await sha256(token),
    userId: input.userId,
    identifier: input.identifier,
    scope: input.scope ?? null,
    payload: input.payload ?? {},
    expiresAt,
    maxAttempts: 1,
  })
  return { token, expiresAt }
}

/** A PKCE `codeChallenge` (S256): base64url SHA-256, 43 characters. */
export const isCodeChallenge = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{43}$/.test(value)

/**
 * Throws a `TypeError` for a `codeChallenge` that is not a PKCE S256
 * challenge: `name` is the function called.
 */
export const assertCodeChallenge = (
  name: string,
  codeChallenge: string | undefined
) => {
  if (codeChallenge !== undefined && !isCodeChallenge(codeChallenge)) {
    throw new TypeError(
      `${name}: codeChallenge must be a base64url SHA-256 (43 characters).`
    )
  }
}

/**
 * Checks the `codeVerifier` of a token bound to a PKCE `codeChallenge`
 * (S256, RFC 7636): `INVALID_CODE_VERIFIER` when it is missing or does
 * not match. A token without challenge accepts any request.
 */
export const assertCodeVerifier = async (
  codeChallenge: unknown,
  codeVerifier: string | undefined
) => {
  if (codeChallenge === undefined || codeChallenge === null) return
  const digest =
    codeVerifier === undefined
      ? undefined
      : toBase64Url(
          new Uint8Array(
            await crypto.subtle.digest(
              'SHA-256',
              new TextEncoder().encode(codeVerifier)
            )
          )
        )
  if (digest === undefined || digest !== codeChallenge) {
    throw new AuthError('INVALID_CODE_VERIFIER')
  }
}

/**
 * The work of `issueLinkToken()` without storing: the branches without
 * account take a comparable time.
 */
export const dummyLinkToken = async () => {
  await sha256(randomToken())
}

/**
 * Time of the requests that answer the same for every address (forgotten
 * password, verification resend, magic link): the branch without account
 * takes as long as the running average of the branch with one, so that
 * the time of an answer does not tell whether an address has an account.
 */
export interface AnswerTiming {
  /** Runs the work of an address with an account, and times it. */
  measure<T>(work: () => Promise<T>): Promise<T>
  /** The branch without account: the work of a token, then a wait. */
  imitate(): Promise<void>
}

export const createAnswerTiming = (): AnswerTiming => {
  // Milliseconds; `performance.now()` is monotonic and not changed by the
  // clock of the tests.
  let average = 0
  let measured = false
  return {
    async measure(work) {
      const started = performance.now()
      try {
        return await work()
      } finally {
        const elapsed = performance.now() - started
        average = measured ? average + (elapsed - average) / 8 : elapsed
        measured = true
      }
    },
    async imitate() {
      const started = performance.now()
      await dummyLinkToken()
      const wait = average - (performance.now() - started)
      if (wait >= 1) {
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    },
  }
}

/** The query of a token received in a request. */
export const tokenQuery = async (
  token: string,
  purpose: VerificationPurpose
) => ({ tokenHash: await sha256(token), purpose, at: new Date() })

/**
 * A valid token of a link and its account, or `INVALID_TOKEN`: unknown,
 * expired, consumed, or of an account that no longer exists.
 */
export const findLinkToken = async (
  provider: DataProvider,
  token: string,
  purpose: VerificationPurpose
): Promise<{ stored: StoredVerificationToken; account: AuthAccount }> => {
  const stored =
    typeof token === 'string' && token !== ''
      ? await provider.tokens!.find(await tokenQuery(token, purpose))
      : undefined
  const account =
    stored?.userId && (await provider.users!.findAccount!(stored.userId))
  if (!stored || !account) throw new AuthError('INVALID_TOKEN')
  return { stored, account }
}

/** Consumes a token found by `findLinkToken()`: one of parallel uses wins. */
export const consumeLinkToken = async (
  provider: DataProvider,
  token: string,
  purpose: VerificationPurpose
) => {
  const consumed = await provider.tokens!.consume(
    await tokenQuery(token, purpose)
  )
  if (!consumed) throw new AuthError('INVALID_TOKEN')
  return consumed
}

/** What a mailbox or a session may still hold for an account. */
const PENDING_PURPOSES = [
  'email_verification',
  'password_reset',
  'email_change',
  'magic_link',
  'login_handoff',
  'mfa_challenge',
] as const satisfies readonly VerificationPurpose[]

/**
 * Invalidates the links and challenges pending for a user: a credential
 * change ends what was started before it.
 */
export const invalidatePendingTokens = async (
  provider: DataProvider,
  userId: string
) => {
  await provider.tokens?.invalidate({
    userId,
    purposes: PENDING_PURPOSES,
    at: new Date(),
  })
}

/**
 * Methods of the data provider that `claimUnverifiedAccount()` calls: the
 * password and the verification, and the credentials of the stores the
 * provider defines. For the `stores` of the features that claim accounts.
 */
export const claimStores = (provider: DataProvider): string[] => [
  'users.setPasswordHash',
  'users.markEmailVerified',
  ...(provider.passkeys ? ['passkeys.list', 'passkeys.delete'] : []),
  ...(provider.identities
    ? ['identities.listByUser', 'identities.delete']
    : []),
  ...(provider.mfa
    ? ['mfa.listFactors', 'mfa.deleteFactor', 'mfa.deleteRecoveryCodes']
    : []),
  ...(provider.trustedDevices ? ['trustedDevices.revokeAll'] : []),
]

/**
 * Removes the passkeys, the linked identities, the second factors, the
 * recovery codes and the trusted devices of a user. Returns whether one
 * was removed.
 */
const removeCredentials = async (
  provider: DataProvider,
  record: RecordEvent,
  userId: string
) => {
  let removed = false
  const { passkeys, identities, mfa, trustedDevices } = provider
  for (const passkey of (await passkeys?.list(userId)) ?? []) {
    await passkeys!.delete(passkey.id)
    await record({ type: 'passkey.removed', userId, passkeyId: passkey.id })
    removed = true
  }
  for (const identity of (await identities?.listByUser(userId)) ?? []) {
    await identities!.delete(identity.id)
    await record({
      type: 'identity.unlinked',
      userId,
      identityId: identity.id,
      provider: identity.provider,
    })
    removed = true
  }
  if (mfa) {
    for (const factor of await mfa.listFactors(userId)) {
      await mfa.deleteFactor(factor.id)
      await record({
        type: 'mfa.factor_removed',
        userId,
        factorId: factor.id,
        factorType: factor.type,
      })
      removed = true
    }
    await mfa.deleteRecoveryCodes(userId)
  }
  const count = (await trustedDevices?.revokeAll(userId, new Date())) ?? 0
  if (count > 0) {
    await record({
      type: 'trusted_device.revoked',
      userId,
      deviceId: undefined,
      count,
      reason: 'factors_changed',
    })
    removed = true
  }
  return removed
}

/**
 * Gives an unverified account to the owner of its address, proven by a
 * link or by a provider: the password, the credentials (passkeys,
 * identities, second factors, recovery codes, trusted devices) and the
 * sessions set before the proof are removed, and the pending links
 * invalidated. With an `outbox` (and `messages`), the owner gets an
 * `account_claimed` notice when a password or a credential was removed.
 * Returns `false`, doing nothing, for a verified account. Runs in the
 * step of the caller.
 */
export const claimUnverifiedAccount = async (
  kit: Pick<AccountsKit, 'sessions' | 'settings'>,
  provider: DataProvider,
  record: RecordEvent,
  account: AuthAccount,
  outbox?: Outbox
): Promise<boolean> => {
  if (account.emailVerified) return false
  const { userId } = account
  if (account.hasPassword) await provider.users!.setPasswordHash!(userId, null)
  const removed = await removeCredentials(provider, record, userId)
  await kit.sessions.revokeAll(provider, record, userId, 'account_claimed')
  await invalidatePendingTokens(provider, userId)
  await provider.users!.markEmailVerified!(userId, new Date())
  await record({ type: 'user.email_verified', userId })
  if (
    (account.hasPassword || removed) &&
    outbox &&
    kit.settings.messages &&
    account.email !== undefined
  ) {
    await outbox.add({
      type: 'account_claimed',
      to: account.email,
      userId,
      passwordRemoved: account.hasPassword,
    })
  }
  return true
}

/** What the account services share. */
export interface AccountsKit {
  readonly settings: ResolvedAuthOptions
  readonly run: RunStep
  readonly runWithMessages: RunWithMessages
  readonly passwords: InternalPasswordService
  readonly flow: AuthenticationFlow
  readonly sessions: SessionService
  readonly link: BuildLink
}

/**
 * Options of a call of an account service: the logger of the messages
 * that cannot be delivered, and `background` (see `AccountContext`).
 */
export type ServiceContext = Pick<AccountContext, 'logger' | 'background'>

/** Meta given to `users.create()` by a call without request. */
export const NO_REQUEST: RequestMeta = {
  ipAddress: '',
  userAgent: '',
  requestId: '',
  clientId: undefined,
}

/** Throws `WEAK_PASSWORD` for a password against the policy. */
export const assertPassword = async (
  passwords: InternalPasswordService,
  password: string,
  email: string | undefined
) => {
  const check = await passwords.check(password, { email })
  if (!check.valid) {
    throw new AuthError('WEAK_PASSWORD', { data: { rule: check.rule } })
  }
}
