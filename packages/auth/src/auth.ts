import type {
  DotpressRequest,
  DotpressResponse,
  PluginCors,
} from '@dotpress/core'
import type { JWK } from 'jose'
import { ALGORITHM, importKeys, type ImportedKeys } from './core/keys.js'
import { createRefreshService, type RefreshService } from './core/refresh.js'
import {
  createSessionService,
  type SessionService,
} from './core/session-service.js'
import {
  createSessionPolicy,
  sessionClaimsOf,
  type SessionPolicy,
} from './core/sessions.js'
import { createSessionsApi, type SessionsService } from './core/sessions-api.js'
import { createTokenService } from './core/tokens.js'
import { createSecretBox, type SecretBox } from './core/secrets.js'
import { createStepRunner, type RunStep } from './core/events.js'
import {
  createAuthenticationFlow,
  type AuthenticationFlow,
} from './core/flow.js'
import { isCookieAuthenticationAllowed } from './csrf.js'
import { resolveCookies } from './options/cookies.js'
import { resolveSettings } from './options/resolve.js'
import {
  createPasswordService,
  type InternalPasswordService,
  type PasswordService,
} from './password/service.js'
import { resolveFeatures, type EnabledFeature } from './features/registry.js'
import {
  createEmailChangeService,
  type EmailChangeService,
} from './accounts/email-change.js'
import {
  createEmailVerificationService,
  type EmailVerificationService,
} from './accounts/email-verification.js'
import {
  createPasswordChange,
  type ChangePassword,
} from './accounts/password-change.js'
import {
  createPasswordResetService,
  type PasswordResetService,
} from './accounts/password-reset.js'
import {
  createLinkBuilder,
  createMessageRunner,
  type AccountsKit,
} from './accounts/shared.js'
import { createSignUpService, type SignUpService } from './accounts/sign-up.js'
import {
  createMagicLinkService,
  type MagicLinkService,
} from './accounts/magic-link.js'
import {
  createHandoffService,
  type HandoffService,
} from './accounts/handoff.js'
import { createMfaEngine, type MfaKit } from './mfa/engine.js'
import {
  createPasskeyAssertions,
  createPasskeysService,
  type PasskeysService,
} from './passkeys/service.js'
import { createOAuthService, type OAuthService } from './oauth/service.js'
import { createSsoService, type SsoService } from './sso/service.js'
import {
  createMfaServices,
  type MfaService,
  type MfaServices,
  type StepUpService,
  type TrustedDevicesService,
} from './mfa/service.js'
import type {
  AuthInitOptions,
  AuthOptions,
  AuthSession,
  AuthUser,
  IssuedTokens,
  LogoutScope,
  ResolvedAuthOptions,
  RevokedSession,
  TokenPair,
  TokenSubject,
} from './types.js'

/** `auth.passwords`: the password functions, and the password change. */
export interface AuthPasswords extends PasswordService {
  /**
   * Changes the password of a user after checking the current one, and
   * revokes the other sessions. Needs `users.findAccount()` and
   * `users.setPasswordHash()`.
   */
  change: ChangePassword
}

/** The services of the account features, `undefined` when off. */
export interface AccountServices {
  signUp: SignUpService | undefined
  emailVerification: EmailVerificationService | undefined
  passwordReset: PasswordResetService | undefined
  emailChange: EmailChangeService | undefined
  magicLink: MagicLinkService | undefined
  handoff: HandoffService | undefined
  changePassword: ChangePassword
}

/**
 * Whether the option `Key` turns a feature on: set, and neither `false`
 * nor `undefined`.
 */
type Enabled<O, Key extends string> = O extends { [K in Key]: infer Option }
  ? Option extends false | undefined
    ? false
    : true
  : false

type Service<O, Key extends string, S> =
  Enabled<O, Key> extends true ? { readonly [K in Key]: S } : unknown

/** Services of the features enabled by the options of `createAuth()`. */
export type AuthServices<O extends AuthOptions> = Service<
  O,
  'signUp',
  SignUpService
> &
  Service<O, 'emailVerification', EmailVerificationService> &
  Service<O, 'passwordReset', PasswordResetService> &
  Service<O, 'emailChange', EmailChangeService> &
  Service<O, 'magicLink', MagicLinkService> &
  Service<O, 'handoff', HandoffService> &
  (Enabled<O, 'mfa'> extends true
    ? {
        readonly mfa: MfaService
        readonly stepUp: StepUpService
        /** With `mfa.trustedDevices` and the `trustedDevices` store. */
        readonly trustedDevices?: TrustedDevicesService
      }
    : unknown) &
  Service<O, 'passkeys', PasskeysService> &
  Service<O, 'oauth', OAuthService> &
  Service<O, 'sso', SsoService>

export interface Auth {
  /**
   * Generates and stores a token pair, starting a session (`method`
   * defaults to `token`).
   */
  generateTokensForUser(subject: TokenSubject): Promise<IssuedTokens>
  /**
   * Rotates a token pair. The access token may be expired, but must be
   * signed by the key pair and match the refresh token.
   *
   * A refresh token can only be used once. Within
   * `refreshTokenReuseInterval` after its first use, it may be presented
   * again (concurrent refreshes, retries after a lost response): a new pair
   * is issued in the same session. After, presenting it again means it was
   * probably stolen: the whole session is revoked, and
   * `REFRESH_TOKEN_REUSED` is thrown.
   *
   * Throws `EXPIRED_REFRESH_TOKEN` when the session reached its inactivity
   * or absolute timeout, and `INVALID_REFRESH_TOKEN` when
   * `findUserById()` no longer returns the user (the session is revoked).
   */
  refreshTokens(
    tokens: TokenPair
  ): Promise<IssuedTokens & { userId: string; user: AuthUser }>
  /**
   * Verifies a valid (not expired) access token, and checks that its
   * session is active: with the `sessions` store (the record is returned
   * as `session`), or with `DataProvider.isSessionRevoked()`. Throws
   * `SESSION_REVOKED` for the tokens of a revoked session.
   */
  verifyAccessToken(accessToken: string): Promise<AuthSession>
  /**
   * Revokes the session of a refresh token (logout). The token may be
   * used, revoked or expired: it still designates its session. Tokens
   * stored before sessions (V1) revoke every session of the user.
   *
   * With `scope: 'all'`, revokes every session of the user, on every
   * device. The token must then be active (neither used, revoked nor
   * expired), and not of an impersonation session: that one throws
   * `IMPERSONATION_FORBIDDEN`.
   *
   * Returns `undefined`, without revoking anything, for an unknown token,
   * or an inactive token with `scope: 'all'`.
   */
  revokeSession(
    refreshToken: string,
    options?: { scope?: LogoutScope }
  ): Promise<RevokedSession | undefined>
  /**
   * Revokes every session of a user, on every device: after a password
   * change, or when an account is disabled (`admin` reason, see
   * `sessions.revokeAll()`). Their refresh tokens stop working at once;
   * their access tokens too with the `sessions` store or
   * `DataProvider.isSessionRevoked()`, else at their expiry.
   */
  revokeUserSessions(userId: string): Promise<void>
  /** End of a session, when an absolute timeout applies to it. */
  getSessionExpiresAt(session: AuthSession): Date | undefined
  /**
   * Public keys as a JSON Web Key Set (RFC 7517): the active key first,
   * then the additional keys. Other services can verify the tokens with
   * it (`createRemoteJWKSet()` of jose).
   */
  getJwks(): Promise<{ keys: JWK[] }>
  /** Roles of a user, from the `getUserRoles` setting. */
  getUserRoles(user: AuthUser): readonly string[]
  /**
   * Sets the token cookies (cookie mode only). They expire with the
   * refresh token (`refreshTokenExpiresAt` of issued tokens), or after the
   * inactivity timeout.
   */
  setAuthCookies(
    res: DotpressResponse,
    tokens: TokenPair & { refreshTokenExpiresAt?: Date }
  ): void
  clearAuthCookies(res: DotpressResponse): void
  /**
   * Whether a request may be authenticated by the cookies: protection
   * against cross-site request forgery (see `cookies.trustedOrigins`).
   * `authPlugin()` checks it on its routes and before reading the access
   * token cookie.
   */
  isCookieAuthenticationAllowed(req: DotpressRequest): Promise<boolean>
  /**
   * Password hashing, verification and policy, with the `password`
   * setting, and the password change of a user.
   */
  readonly passwords: AuthPasswords
  /** Listing, revocation and impersonation of the sessions. */
  readonly sessions: SessionsService
}

/** What `authPlugin()` needs of an auth service, besides its methods. */
export interface AuthInternals {
  readonly settings: ResolvedAuthOptions
  /** Features enabled by the options: `authPlugin()` registers their routes. */
  readonly features: readonly EnabledFeature[]
  /** Password service, with the login upgrade of the hashes. */
  readonly passwords: InternalPasswordService
  /** Encryption and keyed hashes, with the `secrets` setting. */
  readonly secrets: SecretBox | undefined
  /** Runs a step: one transaction for its writes and its events. */
  readonly run: RunStep
  /** Session lifetimes and claims. */
  readonly policy: SessionPolicy
  /** Start, check and revocation of the sessions, inside steps. */
  readonly sessions: SessionService
  /** `refreshTokens()` and `revokeSession()`, with the request of the step. */
  readonly refresh: RefreshService
  /** Account gate, `beforeSession` and session of the first factors. */
  readonly flow: AuthenticationFlow
  /** Services of the account features, and the password change. */
  readonly accounts: AccountServices
  /** Second factors, step-up and trusted devices, with `mfa`. */
  readonly mfa: MfaServices | undefined
  /** Passkeys, with `passkeys`. */
  readonly passkeys: PasskeysService | undefined
  /** OAuth logins and identities, with `oauth`. */
  readonly oauth: OAuthService | undefined
  /** Enterprise SSO, with `sso`. */
  readonly sso: SsoService | undefined
  /**
   * Imports the keys. Fails with an explicit message on invalid keys.
   * `authPlugin()` calls it at startup, with the browser path of its routes.
   */
  init(options?: AuthInitOptions): Promise<void>
}

const internals = new WeakMap<Auth, AuthInternals>()

/**
 * The internals of a service created by `createAuth()`, or `undefined` for
 * any other value.
 */
export const internalsOf = (auth: unknown): AuthInternals | undefined =>
  typeof auth === 'object' && auth !== null
    ? internals.get(auth as Auth)
    : undefined

/**
 * Creates the authentication service. It works without an app (scripts,
 * workers), and is plugged into an app with `authPlugin()`.
 *
 * @example
 * const auth = createAuth({ keys, dataProvider })
 * await createApp({ adapter, plugins: [authPlugin(auth)] })
 */
export const createAuth = <const O extends AuthOptions>(
  input: O
): Auth & AuthServices<O> => {
  const settings = resolveSettings(input)
  const features = resolveFeatures(settings)
  let keys: Promise<ImportedKeys> | undefined

  const getKeys = () => {
    keys ??= importKeys(settings.keys).catch((error: unknown) => {
      // Allows a later call to retry, and to report the error again.
      keys = undefined
      throw error
    })
    return keys
  }

  const policy = createSessionPolicy(settings)
  const passwords = createPasswordService(settings.password)
  const secrets = settings.secrets && createSecretBox(settings.secrets)
  const run = createStepRunner(settings)
  const tokens = createTokenService(settings, getKeys, policy)
  const sessions = createSessionService(settings, policy, tokens)
  const refresh = createRefreshService(
    settings,
    getKeys,
    policy,
    tokens,
    sessions,
    run
  )
  const sessionsApi = createSessionsApi(settings, sessions, run)
  const runWithMessages = createMessageRunner(settings, run)
  const passkeyAssertions =
    settings.passkeys &&
    createPasskeyAssertions(settings, run, settings.passkeys)
  const mfaKit: MfaKit | undefined = settings.mfa && {
    settings,
    mfa: settings.mfa,
    run,
    runWithMessages,
    secrets,
    passkeys: passkeyAssertions,
  }
  const mfaEngine = mfaKit && createMfaEngine(mfaKit)
  const flow = createAuthenticationFlow(
    settings,
    sessions,
    run,
    mfaEngine?.gate
  )
  const mfaServices =
    mfaKit &&
    mfaEngine &&
    createMfaServices({
      ...mfaKit,
      engine: mfaEngine,
      flow,
      tokens,
      passwords,
      sessions,
    })
  const kit: AccountsKit = {
    settings,
    run,
    runWithMessages,
    passwords,
    flow,
    sessions,
    link: createLinkBuilder(settings),
  }
  const accounts: AccountServices = {
    signUp: settings.signUp && createSignUpService(kit),
    emailVerification:
      settings.emailVerification && createEmailVerificationService(kit),
    passwordReset: settings.passwordReset && createPasswordResetService(kit),
    emailChange: settings.emailChange && createEmailChangeService(kit),
    magicLink: settings.magicLink && createMagicLinkService(kit),
    handoff: settings.handoff && createHandoffService(kit),
    changePassword: createPasswordChange(kit),
  }
  const passkeysService =
    settings.passkeys &&
    passkeyAssertions &&
    createPasskeysService(
      { accounts: kit, feature: settings.passkeys, secrets },
      passkeyAssertions
    )
  const oauthService =
    settings.oauth &&
    secrets &&
    createOAuthService({
      accounts: kit,
      feature: settings.oauth,
      secrets,
      handoff: accounts.handoff,
    })
  const ssoService =
    settings.sso &&
    secrets &&
    createSsoService({
      accounts: kit,
      feature: settings.sso,
      secrets,
      handoff: accounts.handoff,
    })

  let routesPath: string | undefined
  let cors: PluginCors | undefined

  /** Trusted origins: `cookies.trustedOrigins`, else the CORS origins. */
  const isTrustedOrigin = (req: DotpressRequest) => (origin: string) => {
    if (input.cookies?.trustedOrigins !== undefined || !cors?.credentials) {
      return settings.cookies.trustedOrigins.includes(origin)
    }
    return cors.isOriginAllowed(req)
  }

  /**
   * Sets the path of the refresh token cookie to the browser path of the
   * auth routes, unless `cookies.refreshTokenPath` is set.
   */
  const bindRoutesPath = (path: string) => {
    if (typeof path !== 'string' || !path.startsWith('/')) {
      throw new TypeError(
        `authPlugin(): the routes path must start with "/", received ${JSON.stringify(path)}.`
      )
    }
    if (routesPath !== undefined && routesPath !== path) {
      throw new Error(
        `authPlugin(): this auth service already serves routes under "${routesPath}": create one auth service per app to serve them under "${path}".`
      )
    }
    routesPath = path
    if (input.cookies?.refreshTokenPath === undefined) {
      settings.cookies = resolveCookies({
        ...input.cookies,
        refreshTokenPath: path,
      })
    }
  }

  const cookieOptions = () => {
    const { httpOnly, secure, sameSite, path, domain } = settings.cookies
    return { httpOnly, secure, sameSite, path, domain }
  }

  const auth: Auth = {
    isCookieAuthenticationAllowed: (req) =>
      isCookieAuthenticationAllowed(req, isTrustedOrigin(req)),

    generateTokensForUser: (subject) =>
      run({ meta: subject.meta }, (provider, record) =>
        sessions.start(
          {
            ...subject,
            method: subject.method ?? 'token',
            amr: subject.amr ?? [],
          },
          provider,
          record
        )
      ),

    refreshTokens: (pair) => refresh.refreshTokens(pair),

    verifyAccessToken: async (accessToken) =>
      sessions.check(await tokens.verifyAccessToken(accessToken)),

    revokeSession: (refreshToken, options) =>
      refresh.revokeSession(refreshToken, options),

    async revokeUserSessions(userId) {
      if (typeof userId !== 'string' || userId === '') {
        throw new TypeError(
          'revokeUserSessions(): userId must be a non-empty string.'
        )
      }
      await sessionsApi.revokeAll(userId, 'admin')
    },

    async getJwks() {
      const { verificationKeys } = await getKeys()
      return {
        keys: verificationKeys.map(({ kid, jwk }) => ({
          ...jwk,
          kid,
          alg: ALGORITHM,
          use: 'sig',
        })),
      }
    },

    getSessionExpiresAt(session) {
      const end = policy.end(
        sessionClaimsOf(session.claims, {
          sub: session.userId,
          auth_time: Math.floor(session.authTime.getTime() / 1000),
          client_id: session.clientId,
        })
      )
      return end === undefined ? undefined : new Date(end * 1000)
    },

    getUserRoles: (user) => settings.getUserRoles(user),

    setAuthCookies(res, tokens) {
      const cookies = settings.cookies
      if (!cookies.enabled) return

      // Both cookies live as long as the refresh token: refreshing requires
      // the access token, even expired (its claims and signature).
      const expiresAt = tokens.refreshTokenExpiresAt?.getTime()
      const options = {
        ...cookieOptions(),
        maxAge:
          expiresAt === undefined
            ? settings.session.idleTimeout
            : Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
      }

      res.setCookie(cookies.refreshTokenName, tokens.refreshToken, {
        ...options,
        path: cookies.refreshTokenPath,
        sameSite: cookies.refreshTokenSameSite,
      })
      if (cookies.accessTokenInCookie) {
        res.setCookie(cookies.accessTokenName, tokens.accessToken, options)
      }
    },

    clearAuthCookies(res) {
      const cookies = settings.cookies
      if (!cookies.enabled) return

      // A cookie is only cleared with its path.
      res.clearCookie(cookies.refreshTokenName, {
        ...cookieOptions(),
        path: cookies.refreshTokenPath,
      })
      if (cookies.accessTokenInCookie) {
        res.clearCookie(cookies.accessTokenName, cookieOptions())
      }
    },

    passwords: {
      hash: (password) => passwords.hash(password),
      verify: (password, hash) => passwords.verify(password, hash),
      needsRehash: (hash) => passwords.needsRehash(hash),
      check: (password, identifiers) => passwords.check(password, identifiers),
      change: accounts.changePassword,
    },

    sessions: sessionsApi,
  }
  const services = Object.assign(
    auth,
    Object.fromEntries(
      Object.entries({
        signUp: accounts.signUp,
        emailVerification: accounts.emailVerification,
        passwordReset: accounts.passwordReset,
        emailChange: accounts.emailChange,
        magicLink: accounts.magicLink,
        handoff: accounts.handoff,
        mfa: mfaServices?.mfa,
        stepUp: mfaServices?.stepUp,
        trustedDevices: mfaServices?.trustedDevices,
        passkeys: passkeysService,
        oauth: oauthService,
        sso: ssoService,
      }).filter(([, service]) => service !== undefined)
    )
  )

  internals.set(auth, {
    settings,
    features,
    passwords,
    secrets,
    run,
    policy,
    sessions,
    refresh,
    flow,
    accounts,
    mfa: mfaServices,
    passkeys: passkeysService,
    oauth: oauthService,
    sso: ssoService,
    init: async (options = {}) => {
      if (options.routesPath !== undefined) bindRoutesPath(options.routesPath)
      if (options.cors !== undefined) cors = options.cors
      // The dummy hash is computed now: otherwise, the first login of an
      // unknown user would take longer.
      await Promise.all([getKeys(), passwords.prepare()])
    },
  })
  return services as Auth & AuthServices<O>
}
