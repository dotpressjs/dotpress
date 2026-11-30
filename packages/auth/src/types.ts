import type {
  DotpressRequest,
  Duration,
  HttpError,
  PluginCors,
  RateLimitStore,
} from '@dotpress/core'
import type { PasswordHasher } from './password/hasher.js'
import type { PasswordPolicyOptions } from './password/policy.js'
import type { ResolvedPasswordOptions } from './password/service.js'
import type { SecretKeyMaterial } from './core/secrets.js'
import type { AuthEvent } from './core/events.js'
import type {
  EmailChangeOptions,
  EmailVerificationOptions,
  HandoffOptions,
  LinksOptions,
  MagicLinkOptions,
  MessagesOptions,
  NewUser,
  PasswordResetOptions,
  RedirectsOptions,
  ResolvedEmailChangeOptions,
  ResolvedEmailVerificationOptions,
  ResolvedHandoffOptions,
  ResolvedMagicLinkOptions,
  ResolvedMessagesOptions,
  ResolvedPasswordResetOptions,
  ResolvedSignUpOptions,
  SignUpOptions,
  VerificationTokenStore,
} from './accounts/types.js'
import type {
  MfaOptions,
  MfaStore,
  ResolvedMfaOptions,
  TrustedDeviceStore,
} from './mfa/types.js'
import type { PasskeysFeature, PasskeyStore } from './passkeys/types.js'
import type { IdentityStore, OAuthFeature } from './oauth/types.js'
import type { SsoFeature } from './sso/types.js'

/**
 * Authenticated user, as returned by `DataProvider.findUserById()`.
 * Declare its shape through module augmentation:
 *
 * @example
 * declare module '@dotpress/auth' {
 *   interface AuthUser {
 *     id: string
 *     roles: string[]
 *   }
 * }
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- completed by module augmentation
export interface AuthUser {}

/**
 * Data of the access token of the current request.
 */
export interface AuthSession {
  readonly userId: string
  /** `username` claim, with the `usernameClaim` setting only. */
  readonly username: string | undefined
  /** Identifier of the access token (`jti` claim), stored with its refresh token. */
  readonly accessTokenId: string
  /**
   * Session of the token (`sid` claim): shared by the tokens rotated from
   * the same login.
   */
  readonly sessionId: string
  /** Client the token was issued for (`client_id` claim). */
  readonly clientId: string | undefined
  /** Roles of the user, used by `requireRole()`. */
  readonly roles: readonly string[]
  /** Decoded token claims. */
  readonly claims: Readonly<Record<string, unknown>>
  /** How the session started (`auth_method` claim). */
  readonly method: AuthMethod
  /** Authentication methods of the session (`amr` claim, RFC 8176). */
  readonly amr: readonly AmrValue[]
  /** Start of the session (`auth_time` claim). */
  readonly authTime: Date
  /** Impersonation: the user acting for `userId` (`act` claim, RFC 8693). */
  readonly actor: SessionActor | undefined
  /** Record of the session, with the `sessions` store of the data provider. */
  readonly session: StoredSession | undefined
}

/**
 * How a session started. `token`: `generateTokensForUser()` without
 * method.
 */
export type AuthMethod =
  | 'password'
  | 'magic_link'
  | 'passkey'
  | 'oauth'
  | 'sso'
  | 'impersonation'
  | 'token'

/**
 * Authentication methods references (RFC 8176), plus `email` (possession
 * of an email address), which RFC 8176 does not register.
 */
export type AmrValue =
  'pwd' | 'otp' | 'sms' | 'email' | 'mfa' | 'hwk' | 'swk' | 'user' | 'fed'

/** Why a session ended; apps may add their own reasons. */
export type SessionRevocationReason =
  | 'logout'
  | 'logout_all'
  | 'user_revoked'
  | 'revoked_others'
  | 'password_changed'
  | 'password_reset'
  | 'email_changed'
  /** Sessions opened before the address of an unverified account was proven. */
  | 'email_verified'
  /** The owner of the address claimed an unverified account. */
  | 'account_claimed'
  /** The first second factor was enrolled. */
  | 'mfa_enabled'
  | 'token_reuse'
  | 'account_disabled'
  | 'admin'
  | 'impersonation_ended'
  | (string & {})

/** The user acting in an impersonation session. */
export interface SessionActor {
  userId: string
}

/** A session record, created at login. */
export interface NewSession {
  /** The `sid` claim of its tokens. */
  id: string
  userId: string
  clientId: string | undefined
  method: AuthMethod
  amr: readonly AmrValue[]
  createdAt: Date
  lastActiveAt: Date
  /** End of the session, with an absolute timeout. */
  expiresAt: Date | undefined
  /** When the session satisfied MFA, if it did. */
  mfaVerifiedAt: Date | undefined
  actor: SessionActor | undefined
  ipAddress: string
  userAgent: string
}

export interface StoredSession extends NewSession {
  /** Last recent authentication (step-up, `markReauthenticated()`). */
  reauthenticatedAt: Date | undefined
  revokedAt: Date | undefined
  revokedReason: SessionRevocationReason | undefined
}

/**
 * Optional store of session records (`dataProvider.sessions`): session
 * listing and revocation routes, `ctx.auth.session`, recent
 * authentication.
 */
export interface SessionStore {
  create(session: NewSession): Promise<void>
  /** A session, revoked or not; `undefined` when unknown. */
  find(sessionId: string): Promise<StoredSession | undefined>
  /** Active sessions of a user (not revoked, not ended), newest first. */
  listByUser(userId: string): Promise<StoredSession[]>
  /** Changes the fields of `patch`: the other fields keep their value. */
  update(
    sessionId: string,
    patch: {
      lastActiveAt?: Date
      mfaVerifiedAt?: Date
      reauthenticatedAt?: Date
      amr?: readonly AmrValue[]
    }
  ): Promise<void>
  /** Revokes a session. Atomic: `false` when it was already revoked. */
  revoke(
    sessionId: string,
    reason: SessionRevocationReason,
    at: Date
  ): Promise<boolean>
  /**
   * Revokes the active sessions of a user, but `exceptSessionId`. Returns
   * the identifiers of the sessions revoked. Atomic: parallel calls report
   * each session once.
   */
  revokeByUser(
    userId: string,
    reason: SessionRevocationReason,
    at: Date,
    options?: { exceptSessionId?: string }
  ): Promise<string[]>
}

/** State of an account, read by the account gate at login. */
export type AccountStatus = 'active' | 'unverified' | 'suspended' | 'disabled'

/** An account, as the authentication flows read it. */
export interface AuthAccount {
  userId: string
  email: string | undefined
  emailVerified: boolean
  status: AccountStatus
  hasPassword: boolean
  /** Only read by the flows that verify it. */
  passwordHash: string | null
}

/** Optional store of accounts (`dataProvider.users`). */
export interface UserStore {
  /**
   * The account of a user, read by the account gate before a session
   * starts; `undefined` when it does not exist.
   */
  findAccount?(userId: string): Promise<AuthAccount | undefined>
  /**
   * The account of an email address, normalized by Dotpress (trimmed,
   * lowercase); `undefined` when none uses it.
   */
  findByEmail?(email: string): Promise<AuthAccount | undefined>
  /**
   * Creates an account at sign-up, inside the transaction of the step:
   * consume an invitation, record consents there. Throw
   * `signUpRejected(reason)` to reject the sign-up. Throws when another
   * account uses the address, whatever its case (unique constraint): of
   * parallel sign-ups with one address, one creates the account.
   */
  create?(user: NewUser, meta: RequestMeta): Promise<{ userId: string }>
  /**
   * Marks the email verified, and activates an `unverified` account. A
   * `suspended` or `disabled` account keeps its status.
   */
  markEmailVerified?(userId: string, at: Date): Promise<void>
  /** Stores the password hash of a user (reset, change); `null` removes it. */
  setPasswordHash?(userId: string, passwordHash: string | null): Promise<void>
  /**
   * Changes the email of a user, verified. A `suspended` or `disabled`
   * account keeps its status. Atomic: `'taken'` when another account uses
   * it (unique constraint).
   */
  setEmail?(userId: string, email: string): Promise<'updated' | 'taken'>
}

export interface KeyPairOptions {
  /** RSA private key, PEM encoded in PKCS#8 (`BEGIN PRIVATE KEY`). */
  privateKey: string
  /** RSA public key, PEM encoded in SPKI (`BEGIN PUBLIC KEY`). */
  publicKey: string
  /**
   * Key identifier (`kid` header of the tokens). Defaults to the RFC 7638
   * thumbprint of the public key.
   */
  kid?: string
  /**
   * Other public keys accepted to verify tokens (SPKI PEM, with an optional
   * `kid`, defaulting to their thumbprint): the previous key after a
   * rotation, or the next key before it, during rolling deployments.
   */
  additionalPublicKeys?: readonly (string | AdditionalPublicKey)[]
}

export interface AdditionalPublicKey {
  publicKey: string
  kid?: string
}

export interface AuthCookieOptions {
  /** Enables cookie mode. Defaults to `false`. */
  enabled?: boolean
  /** Defaults to `true`. */
  httpOnly?: boolean
  /**
   * Defaults to `true`. Chrome and Firefox accept secure cookies on
   * `http://localhost`, Safari does not: use HTTPS, or `false` in
   * development.
   */
  secure?: boolean
  /** Defaults to `lax`. */
  sameSite?: 'strict' | 'lax' | 'none'
  /**
   * `SameSite` attribute of the refresh token cookie, which never needs to
   * accompany a navigation from another site. Defaults to `strict`, or to
   * `none` when `sameSite` is `none`.
   */
  refreshTokenSameSite?: 'strict' | 'lax' | 'none'
  /**
   * Origins allowed to send requests authenticated by the cookies, besides
   * the API origin: for example `https://app.example.com` when the app is
   * served from another subdomain. Other cross-origin requests do not use
   * the cookies (protection against cross-site request forgery).
   *
   * Defaults to the origins allowed by the `cors` option of the app, when
   * it allows credentials (`authPlugin()`), else to none.
   */
  trustedOrigins?: readonly string[]
  domain?: string
  /** Path of the access token cookie. Defaults to `/`. */
  path?: string
  /**
   * Path of the refresh token cookie: the browser path of the auth routes,
   * the only ones that need it. With `authPlugin()`, defaults to the path
   * of its routes, including the `basePath` or `publicBasePath` of the app
   * (for example `/my-app/api/auth`). Defaults to `/auth` otherwise.
   */
  refreshTokenPath?: string
  /**
   * Defaults to `dotpress_access_token`, prefixed with `__Host-` when the
   * cookie is secure, without domain and with path `/`, or with
   * `__Secure-` when it is only secure.
   */
  accessTokenName?: string
  /**
   * Defaults to `dotpress_refresh_token`, prefixed like the access token
   * cookie (`__Secure-` with the default path).
   */
  refreshTokenName?: string
  /**
   * Cookie of the trusted device token (`mfa.trustedDevices`), sent to the
   * auth routes only. Defaults to `dotpress_trusted_device`, prefixed like
   * the refresh token cookie.
   */
  trustedDeviceName?: string
  /** Also stores the access token in a cookie. Defaults to `false`. */
  accessTokenInCookie?: boolean
}

export type ResolvedCookieOptions = Required<
  Omit<AuthCookieOptions, 'domain'>
> & {
  domain: string | undefined
}

/** Why a login failed. */
export type LoginErrorType =
  | 'invalid_username'
  | 'invalid_password'
  | 'invalid_role'
  /** Blocked by a login rate limit, before checking the password. */
  | 'too_many_attempts'
  /** Valid password, account rejected by the account gate. */
  | 'account_suspended'
  | 'account_disabled'
  | 'email_not_verified'
  /** Valid password, the address logs in with SSO (`SSO_REQUIRED`). */
  | 'sso_required'

export interface LoginFailedEvent {
  username: string
  errorType: LoginErrorType
  /** `clientId` sent at login; empty when missing. */
  clientId: string
  ipAddress: string
}

/** Login attempt, before the password is checked. */
export interface BeforeLoginEvent {
  username: string
  /** `clientId` sent at login; empty when missing. */
  clientId: string
  ipAddress: string
  req: DotpressRequest
}

/** At most `max` attempts, or failures, per `window`, for one key. */
export interface RateLimit {
  max: number
  /** A number of seconds, or a duration like `'1m'` or `'1h'`. */
  window: Duration
  /**
   * What the counter counts. `'attempts'` (default): every attempt,
   * counted before it is evaluated, so that parallel attempts cannot pass
   * the limit. `'failures'`: failed attempts only, so that successful
   * users never consume it; parallel attempts may exceed `max` by the
   * number in flight. Needs a store with `peek()`.
   */
  count?: 'attempts' | 'failures'
}

/**
 * The limits of one key: a limit, several windows that must all pass
 * (bursts and sustained abuse), or `false` to disable the counter.
 */
export type RateLimits =
  RateLimit | readonly [RateLimit, ...RateLimit[]] | false

/**
 * Login limits, counted whether the account exists or not. The keys are
 * hashed, and the username normalized (letter case, spaces).
 */
export interface LoginRateLimits {
  /**
   * Against brute force from one client, without letting others block
   * the account. Defaults to 5 attempts per minute, reset by a success.
   */
  usernameAndIp?: RateLimits
  /**
   * Against distributed brute force on an account. Defaults to 100
   * attempts per hour (NIST SP 800-63B).
   */
  username?: RateLimits
  /** Against one client trying many accounts. Off by default. */
  ip?: RateLimits
}

/** Rate limits of the authentication routes. */
export interface RateLimitsOptions {
  /**
   * Counters storage. Defaults to an in-memory store, for a single
   * instance: use a shared store (Redis, database) with several instances.
   */
  store?: RateLimitStore
  /** Limits of `POST /auth/login`. */
  login?: LoginRateLimits
  /**
   * Sign-ups per IP address (5 per hour) and per address (3 per hour: the
   * sign-up of an existing address sends an email).
   */
  signUp?: { ip?: RateLimits; email?: RateLimits }
  /**
   * Requests that send an email: verification resend, forgotten password,
   * email change. Defaults to 3 per hour per address, 10 per hour per IP
   * address.
   */
  emailRequests?: { email?: RateLimits; ip?: RateLimits }
  /**
   * Checks of the links of the emails (verification, reset, email
   * change). Defaults to 10 per 15 minutes per IP address.
   */
  tokenChecks?: { ip?: RateLimits }
  /**
   * Wrong current passwords and codes (password and email change, factor
   * confirmation, step-up) per user. Defaults to 10 failures and 30
   * attempts per 15 minutes: the attempts ceiling is atomic, parallel
   * failures are not.
   */
  stepUp?: { user?: RateLimits }
  /**
   * Codes of MFA. `sendCode`: codes sent by email or SMS per user, 5 per
   * 15 minutes. `verify`: codes per user, across challenges, 10 failures
   * and 30 attempts per 15 minutes. `enrollIp`: factor enrollments that
   * send a code, per IP address, 10 per hour. `phoneNumber`: codes sent to
   * one phone number (enrollment, login, step-up), 3 per hour.
   */
  mfa?: {
    sendCode?: RateLimits
    verify?: RateLimits
    enrollIp?: RateLimits
    phoneNumber?: RateLimits
  }
  /** Passkey login challenges per IP address. Defaults to 30 per 15 minutes. */
  passkeys?: { ip?: RateLimits }
  /**
   * OAuth flows per IP address: `ip` counts the flows started, `callbackIp`
   * the callbacks. Defaults to 30 per 15 minutes each.
   */
  oauth?: { ip?: RateLimits; callbackIp?: RateLimits }
  /**
   * SSO per IP address: `ip` counts the flows started and the discoveries,
   * `callbackIp` the OIDC callbacks and SAML responses. Defaults to 30 per
   * 15 minutes each.
   */
  sso?: { ip?: RateLimits; callbackIp?: RateLimits }
}

/** A rate limit, with its window in seconds. */
export interface ResolvedRateLimit {
  max: number
  window: number
  count: 'attempts' | 'failures'
}

type ResolvedGroup<Keys extends string> = Readonly<
  Record<Keys, readonly ResolvedRateLimit[]>
>

export interface ResolvedRateLimits {
  store: RateLimitStore
  login: ResolvedGroup<keyof LoginRateLimits>
  signUp: ResolvedGroup<'ip' | 'email'>
  emailRequests: ResolvedGroup<'email' | 'ip'>
  tokenChecks: ResolvedGroup<'ip'>
  stepUp: ResolvedGroup<'user'>
  mfa: ResolvedGroup<'sendCode' | 'verify' | 'enrollIp' | 'phoneNumber'>
  passkeys: ResolvedGroup<'ip'>
  oauth: ResolvedGroup<'ip' | 'callbackIp'>
  sso: ResolvedGroup<'ip' | 'callbackIp'>
}

export interface RefreshTokenReuseEvent {
  userId: string
  /** Revoked session; undefined for tokens stored before sessions (V1). */
  sessionId: string | undefined
  /** `jti` of the access token the reused refresh token was issued with. */
  accessTokenId: string
}

export interface LoginSuccessEvent {
  userId: string
  username: string
  /** `clientId` sent at login; empty when missing. */
  clientId: string
  ipAddress: string
}

/**
 * Refresh token to store. The token itself is never given: only its
 * SHA-256 hash, which `findRefreshToken()` receives.
 */
export interface NewRefreshToken {
  tokenHash: string
  userId: string
  /** `jti` of the access token issued with the refresh token. */
  accessTokenId: string
  /**
   * Session the token belongs to: created at login, kept by every
   * rotation. Used to revoke the whole session when a token is reused.
   */
  sessionId: string
  expiresAt: Date
}

/**
 * Sessions revoked by a logout: the current session, or every session of
 * the user.
 */
export type LogoutScope = 'current' | 'all'

/** Session revoked by `revokeSession()`. */
export interface RevokedSession {
  userId: string
  /** `undefined` for tokens stored before sessions (V1). */
  sessionId: string | undefined
}

export interface RefreshTokenData {
  userId: string
  accessTokenId: string
  /** `null` or missing for tokens stored before sessions (V1). */
  sessionId?: string | null
  expiresAt: Date
  isUsed: boolean
  /** When the token was used (see `refreshTokenReuseInterval`). */
  usedAt?: Date | null
  revokedAt?: Date | null
}

export interface UserIdentifiers {
  userId: string
  /**
   * bcrypt hash of the password. `null` (or an empty string) for accounts
   * without password (SSO, pending invitation): their login fails like a
   * wrong password, in the same time.
   */
  passwordHash: string | null
  role?: string
  /**
   * Checked after a valid password, before the session starts:
   * `suspended` and `disabled` accounts get `ACCOUNT_SUSPENDED` and
   * `ACCOUNT_DISABLED`. Defaults to `active`. `users.findAccount()`,
   * when defined, is read instead.
   */
  status?: AccountStatus
}

/**
 * Storage of users and refresh tokens, implemented by the application
 * (Prisma, Drizzle, SQL…).
 */
export interface DataProvider {
  storeRefreshToken(payload: NewRefreshToken): Promise<void>
  findRefreshToken(tokenHash: string): Promise<RefreshTokenData | undefined>
  /** Marks a token as used, storing `usedAt`. */
  markRefreshTokenAsUsed(tokenHash: string, usedAt: Date): Promise<void>
  /** Revokes every refresh token of a user. */
  revokeUserTokens(userId: string): Promise<void>
  /** Revokes every refresh token of a session. */
  revokeSessionTokens(sessionId: string): Promise<void>
  /**
   * User of a token, on every authenticated request and every refresh.
   * Return `undefined` for a deleted, disabled or banned account: its
   * requests are rejected at once, and its sessions end at their next
   * refresh.
   */
  findUserById(userId: string): Promise<AuthUser | undefined>
  findUserIdentifiers(username: string): Promise<UserIdentifiers | undefined>
  /**
   * Optional. Whether a session (the `sid` claim) was revoked:
   * `revokeSessionTokens()`, and `sessions.revoke()` or
   * `sessions.revokeByUser()` with the sessions store, make it `true`.
   * When defined, it is checked on every authenticated request, so that
   * the access tokens of a revoked session (logout, refresh token reuse,
   * password change) stop working at once, instead of at their expiry.
   * It costs one lookup per request: see the README for implementations.
   */
  isSessionRevoked?(sessionId: string): Promise<boolean>
  /**
   * Optional. Stores a new hash of the password of a user, computed at
   * login when the stored hash comes from a legacy hasher, or from the
   * active one with other parameters (for example a raised bcrypt cost).
   * Errors are logged, and do not fail the login.
   */
  updatePasswordHash?(
    userId: string,
    passwordHash: string,
    /**
     * The hash the login checked: store the new one only while the stored
     * hash is still this one (compare-and-set), so that a password reset
     * or change made meanwhile is kept.
     */
    previousHash: string
  ): Promise<void>
  /**
   * Optional. Runs `fn` in a transaction of the database, with a data
   * provider bound to it: every store of that provider writes in the
   * transaction, and a failed `fn` leaves none of its writes. Dotpress runs
   * each step that writes several records (refresh token rotation, logout,
   * events) through it, and makes every call of the step on the provider
   * it receives. Without it, each method must be atomic on its own.
   */
  transaction?<T>(fn: (provider: DataProvider) => Promise<T>): Promise<T>
  /**
   * Optional. Stores an event (audit log, outbox), inside the transaction
   * of its step: an error fails the step.
   */
  recordEvent?(event: AuthEvent): Promise<void>
  /** Optional. Accounts: the account gate reads `users.findAccount()`. */
  users?: UserStore
  /** Optional. Session records: see `SessionStore`. */
  sessions?: SessionStore
  /** Optional. Single-use tokens of the links sent by email. */
  tokens?: VerificationTokenStore
  /** Optional. Second factors and recovery codes, with `mfa`. */
  mfa?: MfaStore
  /** Optional. Trusted devices, with `mfa.trustedDevices`. */
  trustedDevices?: TrustedDeviceStore
  /** Optional. Passkeys, with `passkeys`. */
  passkeys?: PasskeyStore
  /** Optional. Provider accounts of the users, with `oauth`. */
  identities?: IdentityStore
}

/**
 * Client applications (`client_id` claim), such as `app` or `backoffice`.
 *
 * The client identifier is declared by the caller at login: it does not
 * prove which application sends a request. It means that the token was
 * issued under the policy of that client (see `isUserRoleAllowed`).
 */
export interface ClientOptions {
  /** Accepted client identifiers. Others are rejected at login (`400`). */
  allowed: readonly string[]
  /** Requires a `clientId` at login. Defaults to `false`. */
  required?: boolean
  /** Checks at login that a user may get a token for a client. */
  isUserRoleAllowed?: (login: {
    userId: string
    /** `role` of `findUserIdentifiers()`. */
    role: string | undefined
    clientId: string
  }) => boolean
  /**
   * Session lifetimes of some clients, overriding the `session` setting
   * (an explicit `absoluteTimeout: undefined` removes the global limit).
   *
   * @example
   * sessions: { backoffice: { idleTimeout: '1d', absoluteTimeout: '1d' } }
   */
  sessions?: Readonly<Record<string, SessionOptions>>
}

/**
 * Session lifetimes: numbers of seconds, or durations like `'14d'`. A
 * session starts at login and is extended by each refresh.
 */
export interface SessionOptions {
  /**
   * Inactivity timeout: the session ends when it is not refreshed during
   * this delay (lifetime of each refresh token). Defaults to 14 days.
   */
  idleTimeout?: Duration
  /**
   * Absolute timeout: the session ends this delay after login, even when
   * it is active. Defaults to none: active sessions never end.
   */
  absoluteTimeout?: Duration | undefined
}

export interface ResolvedSessionOptions {
  idleTimeout: number
  absoluteTimeout: number | undefined
}

/** The `session` setting: default lifetimes, and the session records. */
export interface SessionSettings extends SessionOptions {
  /**
   * With the `sessions` store, `lastActiveAt` is written at most once per
   * interval. Defaults to 5 minutes.
   */
  touchInterval?: Duration
  /**
   * Lifetimes of a new session, over the defaults and `clients.sessions`
   * (for example from a workspace setting). The session keeps them on
   * every rotation.
   */
  resolve?: (input: {
    userId: string
    clientId: string | undefined
    method: AuthMethod
  }) => SessionOptions | Promise<SessionOptions>
  /**
   * `POST /auth/sessions/revoke-others` requires an authentication of
   * less than 10 minutes. Defaults to `true`.
   */
  revokeOthersRequiresRecentAuth?: boolean
}

export interface ResolvedSessionSettings extends ResolvedSessionOptions {
  /** In seconds. */
  touchInterval: number
  resolve: SessionSettings['resolve']
  revokeOthersRequiresRecentAuth: boolean
}

/** Input of the `claims` setting. */
export interface ClaimsInput {
  userId: string
  clientId: string | undefined
  method: AuthMethod
  session: {
    id: string
    method: AuthMethod
    amr: readonly AmrValue[]
    actor: SessionActor | undefined
  }
}

/** Input of `beforeSession`: a first factor succeeded. */
export interface BeforeSessionEvent {
  userId: string
  method: AuthMethod
  amr: readonly AmrValue[]
  clientId: string | undefined
  /** With `users.findAccount()`. */
  account: AuthAccount | undefined
  meta: RequestMeta
}

/** Rejection of a login by `beforeSession`. */
export interface SessionRejection {
  /** Code of the app, returned in `data.reason`: `OUTSIDE_WORKING_HOURS`… */
  reject: string
}

/** What `beforeSession` decides: reject the login, or require a second factor. */
export type BeforeSessionResult = SessionRejection | { requireMfa: true }

export interface AuthOptions {
  keys: KeyPairOptions
  dataProvider: DataProvider
  /**
   * Access token lifetime: a number of seconds, or a duration like `'15m'`.
   * Defaults to 15 minutes: the longest delay during which the token of a
   * revoked session still works, without `DataProvider.isSessionRevoked()`.
   */
  accessTokenTTL?: Duration
  /** Session lifetimes (inactivity and absolute timeouts). */
  session?: SessionSettings
  /**
   * `iss` claim of the access tokens, checked on every request: for
   * example the URL of the API. Use a different value per environment
   * and application, especially when they share a key pair.
   */
  issuer: string
  /**
   * `aud` claim of the access tokens: the API that accepts them, checked
   * on every request. Defaults to `issuer`.
   */
  audience?: string
  cookies?: AuthCookieOptions
  clients?: ClientOptions
  onLoginFailed?: (event: LoginFailedEvent) => void | Promise<void>
  onLoginSuccess?: (event: LoginSuccessEvent) => void | Promise<void>
  /**
   * Rate limits (brute force protection), enabled by default. `false`
   * disables them, when the infrastructure (gateway, WAF) already limits
   * the authentication routes.
   */
  rateLimits?: RateLimitsOptions | false
  /**
   * Called before checking the password, after the rate limits: return
   * an error (`tooManyRequestsError()`, `forbiddenError()`…) to reject the
   * attempt, for example to require a CAPTCHA or to block an IP address.
   */
  beforeLogin?: (
    event: BeforeLoginEvent
  ) => Promise<HttpError | void> | HttpError | void
  /** Password hashing and policy. */
  password?: PasswordOptions
  /**
   * Keys of the secrets that Dotpress encrypts or hashes before they reach
   * the data provider (TOTP seeds, recovery codes, state cookies). Required
   * by the features that store such secrets.
   */
  secrets?: SecretsOptions
  /**
   * Writes the `username` claim in the access tokens. Defaults to `false`:
   * a username is often an email address, readable by anyone holding the
   * token (it is only base64 encoded); `sub` identifies the user.
   */
  usernameClaim?: boolean
  /**
   * Delay after its first use during which a refresh token can be
   * presented again without being treated as stolen: concurrent refreshes
   * (several tabs) and retries after a lost response get a new token pair
   * in the same session. A number of seconds, or a duration like `'10s'`.
   * Defaults to 10 seconds; 0 disables it.
   */
  refreshTokenReuseInterval?: Duration
  /**
   * Called when a used refresh token is presented again after the reuse
   * interval: the session has been revoked, as the token was probably
   * stolen. Errors thrown by the hook are ignored.
   */
  onRefreshTokenReuse?: (event: RefreshTokenReuseEvent) => void | Promise<void>
  /**
   * Called with each event, after its step is committed: logs, metrics.
   * Best effort: errors are logged and ignored. Use
   * `dataProvider.recordEvent()` for durable records.
   */
  onEvent?: (event: AuthEvent) => void | Promise<void>
  /**
   * Roles of a user, checked by `requireRole()`. Defaults to its `roles`
   * array, or to its `role` string.
   */
  getUserRoles?: (user: AuthUser) => readonly string[]
  /**
   * Custom claims of the access tokens, computed at each issuance (login
   * and rotation). The claims written by Dotpress (`sub`, `sid`, `amr`…)
   * are reserved.
   */
  claims?: (
    input: ClaimsInput
  ) => Record<string, unknown> | Promise<Record<string, unknown>>
  /**
   * Called after a valid first factor and the account gate, before the
   * session starts: return `{ reject: reason }` to reject the login (a
   * workspace policy, a time window…), answered `403 SESSION_REJECTED`
   * with `data.reason`, or `{ requireMfa: true }` to require a second
   * factor (with `mfa`).
   */
  beforeSession?: (
    event: BeforeSessionEvent
  ) => Promise<BeforeSessionResult | void> | BeforeSessionResult | void
  /**
   * Delivery of the messages of the account features (verification,
   * reset, email change links). Required by these features.
   */
  messages?: MessagesOptions
  /** URLs of the links of the messages. Required with `messages`. */
  links?: LinksOptions
  /** URLs accepted for the `redirectTo` fields. */
  redirects?: RedirectsOptions
  /** `POST /auth/sign-up`. Off by default. */
  signUp?: SignUpOptions | boolean
  /** `POST /auth/email/verify` and `/auth/email/resend`. Off by default. */
  emailVerification?: EmailVerificationOptions | boolean
  /** `POST /auth/password/forgot` and `/auth/password/reset`. Off by default. */
  passwordReset?: PasswordResetOptions | boolean
  /** `POST /auth/email/change` and `/auth/email/change/confirm`. Off by default. */
  emailChange?: EmailChangeOptions | boolean
  /** `POST /auth/magic-link` and `/auth/magic-link/verify`. Off by default. */
  magicLink?: MagicLinkOptions | boolean
  /**
   * `POST /auth/token`: exchange of the one-time codes of the redirect
   * flows (`auth.handoff.issue()`). Off by default.
   */
  handoff?: HandoffOptions | boolean
  /**
   * Second factors: TOTP, codes by email or SMS, recovery codes, trusted
   * devices, and step-up. Off by default.
   */
  mfa?: MfaOptions
  /**
   * Passkeys (WebAuthn): login without password, second factor and
   * step-up. `createPasskeys()` of `@dotpress/auth/passkeys`. Off by
   * default.
   */
  passkeys?: PasskeysFeature
  /**
   * Login with Google, GitHub, Microsoft, Apple or any OIDC provider, and
   * linked identities. `createOAuth()` of `@dotpress/auth/oauth`; needs
   * `secrets` (state cookie) and `redirects`. Off by default.
   */
  oauth?: OAuthFeature
  /**
   * Enterprise SSO: OIDC and SAML connections per tenant, discovery and
   * enforcement by email domain. `createSso()` of `@dotpress/auth/sso`;
   * needs `secrets` (state cookie) and `redirects`. Off by default.
   */
  sso?: SsoFeature
}

/** Options of the setup of an auth service by `authPlugin()`. */
export interface AuthInitOptions {
  /**
   * Browser path of the auth routes, used as the default path of the
   * refresh token cookie. An auth service serves a single path.
   */
  routesPath?: string
  /**
   * CORS settings of the app (`api.cors`). When `cookies.trustedOrigins`
   * is not set and CORS allows credentials, the origins allowed by CORS
   * are trusted.
   */
  cors?: PluginCors
}

export interface ResolvedAuthOptions extends Required<
  Omit<
    AuthOptions,
    | 'password'
    | 'secrets'
    | 'cookies'
    | 'clients'
    | 'session'
    | 'onLoginFailed'
    | 'onLoginSuccess'
    | 'rateLimits'
    | 'beforeLogin'
    | 'onRefreshTokenReuse'
    | 'onEvent'
    | 'claims'
    | 'beforeSession'
    | 'accessTokenTTL'
    | 'refreshTokenReuseInterval'
    | 'messages'
    | 'links'
    | 'redirects'
    | 'signUp'
    | 'emailVerification'
    | 'passwordReset'
    | 'emailChange'
    | 'magicLink'
    | 'handoff'
    | 'mfa'
    | 'passkeys'
    | 'oauth'
    | 'sso'
  >
> {
  /** In seconds. */
  accessTokenTTL: number
  /** In seconds. */
  refreshTokenReuseInterval: number
  /** Session lifetimes of the clients, in seconds. */
  clientSessions: Readonly<Record<string, Partial<ResolvedSessionOptions>>>
  cookies: ResolvedCookieOptions
  clients: ClientOptions | undefined
  session: ResolvedSessionSettings
  onLoginFailed: AuthOptions['onLoginFailed']
  onLoginSuccess: AuthOptions['onLoginSuccess']
  rateLimits: ResolvedRateLimits | undefined
  beforeLogin: AuthOptions['beforeLogin']
  onRefreshTokenReuse: AuthOptions['onRefreshTokenReuse']
  onEvent: AuthOptions['onEvent']
  claims: AuthOptions['claims']
  beforeSession: AuthOptions['beforeSession']
  password: ResolvedPasswordOptions
  /** Decoded keys of the `secrets` setting, when set. */
  secrets: readonly SecretKeyMaterial[] | undefined
  messages: ResolvedMessagesOptions | undefined
  links: LinksOptions | undefined
  /** Allowed `redirectTo` URLs, parsed. */
  redirects: readonly URL[]
  signUp: ResolvedSignUpOptions | undefined
  emailVerification: ResolvedEmailVerificationOptions | undefined
  passwordReset: ResolvedPasswordResetOptions | undefined
  emailChange: ResolvedEmailChangeOptions | undefined
  magicLink: ResolvedMagicLinkOptions | undefined
  handoff: ResolvedHandoffOptions | undefined
  mfa: ResolvedMfaOptions | undefined
  passkeys: PasskeysFeature | undefined
  oauth: OAuthFeature | undefined
  sso: SsoFeature | undefined
}

/**
 * A key of the `secrets` setting: 32 random bytes, base64 encoded
 * (`openssl rand -base64 32`).
 */
export interface SecretKey {
  /** Identifier stored with the values the key protects: never reuse one. */
  id: string
  key: string
}

export interface SecretsOptions {
  /**
   * The first key encrypts and hashes new values; every key decrypts and
   * verifies (rotation). Removing a key makes the values it protects
   * unreadable.
   */
  keys: readonly [SecretKey, ...SecretKey[]]
}

/** The request that triggered an operation, in the events. */
export interface RequestMeta {
  /** Client IP address; empty for local requests. */
  ipAddress: string
  userAgent: string
  /** Request identifier of the app (`x-request-id`). */
  requestId: string
  /** `clientId` sent with the request, if any. */
  clientId: string | undefined
}

export interface PasswordOptions {
  /**
   * Hasher of new passwords, and of the dummy hash compared when the user
   * is unknown or has no password, so that every login takes the same
   * time. Defaults to `createBcryptHasher()` (cost 12); prefer
   * `createArgon2idHasher()` of `@dotpress/auth/argon2` on Node.js 24.7 or
   * later.
   */
  hasher?: PasswordHasher
  /**
   * Hashers accepted to verify existing hashes only, for example
   * `createBcryptHasher()` after moving to argon2id. A successful login
   * hashes the password again with `hasher` when
   * `DataProvider.updatePasswordHash()` is defined.
   */
  legacyHashers?: readonly PasswordHasher[]
  /** Rules of `auth.passwords.check()`. */
  policy?: PasswordPolicyOptions
  /**
   * `POST /auth/password/change` of a user with a second factor requires
   * a second factor within 10 minutes (`403 MFA_REQUIRED`): at login, or
   * by step-up. Defaults to `true`, with `mfa`.
   */
  changeRequiresMfa?: boolean
}

export interface TokenPair {
  accessToken: string
  refreshToken: string
}

export interface TokenSubject {
  userId: string
  /** Written in the token with the `usernameClaim` setting only. */
  username?: string
  /** `client_id` claim. Must be allowed by the `clients` setting. */
  clientId?: string
  /** How the session started. Defaults to `token`. */
  method?: AuthMethod
  /** Authentication methods of the session. Defaults to none. */
  amr?: readonly AmrValue[]
  /** The request starting the session, for its record and its events. */
  meta?: RequestMeta
}

/** Token pair issued at login or by a refresh. */
export interface IssuedTokens extends TokenPair {
  /** The session of the tokens (`sid` claim). */
  sessionId: string
  accessTokenExpiresAt: Date
  refreshTokenExpiresAt: Date
  /** End of the session, when an absolute timeout applies. */
  sessionExpiresAt: Date | undefined
}

/** Access token signed by the service. */
export interface CreatedAccessToken {
  accessTokenId: string
  accessToken: string
  expiresAt: Date
}

export interface CreatedRefreshToken {
  token: string
  tokenHash: string
}
