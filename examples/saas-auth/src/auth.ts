import {
  createAuth,
  type Auth,
  type AuthEvent,
  type DataProvider,
  type KeyPairOptions,
  type MessagesOptions,
  type PasswordHasher,
  type SecretKey,
} from '@dotpress/auth'
import {
  createGitHubProvider,
  createGoogleProvider,
  createOAuth,
  type OAuthProvider,
} from '@dotpress/auth/oauth'
import { createPasskeys } from '@dotpress/auth/passkeys'
import type { Logger, RateLimitStore } from '@dotpress/core'
import type { Config } from './config.ts'
import type { TenantStore } from './db/tenants.ts'
import { createSafeFetch } from './safe-fetch.ts'
import { createTenantSso } from './sso.ts'

// Type of ctx.user: what dataProvider.findUserById() returns.
declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}

export interface AuthServiceOptions {
  keys: KeyPairOptions
  secretKey: SecretKey
  dataProvider: DataProvider
  tenants: TenantStore
  /** Rate limit counters, and the replay store of the SAML assertions. */
  rateLimitStore: RateLimitStore
  /** Public URL of the API. */
  apiUrl: string
  /** URL of the front-end. */
  appUrl: string
  /** Domain of the passkeys. */
  rpId: string
  /** Delivers the emails: verification, reset, magic links, MFA codes. */
  messages: MessagesOptions
  /** Social login: none turns the OAuth routes off. */
  oauthProviders: readonly OAuthProvider[]
  /**
   * The fetch of the requests to the SSO IdPs (OpenID Connect). Defaults
   * to `createSafeFetch()`: public https hosts only.
   */
  ssoFetch?: typeof fetch
  /** Password hasher. Defaults to bcrypt, cost 12. */
  passwordHasher?: PasswordHasher
  /** Receives the events, once their step is committed. */
  logger?: Logger
}

/** The social login providers whose client is configured. */
export const oauthProvidersOf = ({
  google,
  github,
}: Pick<Config, 'google' | 'github'>): OAuthProvider[] => [
  ...(google ? [createGoogleProvider(google)] : []),
  ...(github ? [createGitHubProvider(github)] : []),
]

/** One line per event in the log, besides the audit_events table. */
const logEvent = (logger: Logger | undefined) => (event: AuthEvent) => {
  logger?.info(
    { event: event.type, userId: event.userId, sessionId: event.sessionId },
    'auth event'
  )
}

/** Every feature of `@dotpress/auth`. */
export const createAuthService = (options: AuthServiceOptions): Auth =>
  createAuth({
    keys: options.keys,
    issuer: options.apiUrl,
    dataProvider: options.dataProvider,
    password: {
      ...(options.passwordHasher && { hasher: options.passwordHasher }),
      // Long passwords rather than complex ones.
      policy: { minLength: 12 },
    },
    // Encrypts the TOTP secrets, the state of the OAuth and SSO flows, and
    // keys the hashes of the recovery codes. The first key encrypts; the
    // others still decrypt, during a rotation.
    secrets: { keys: [options.secretKey] },
    // The flows that leave the API (OAuth, SSO, links) end on the front-end.
    redirects: { allowed: [options.appUrl] },
    links: { baseUrl: options.appUrl },
    messages: options.messages,
    // Clients choose at login: { mode: 'cookie' } for browsers (httpOnly
    // cookies), the body otherwise (mobile apps, other services). The
    // cookies authenticate the requests of the front-end only (CSRF).
    cookies: {
      enabled: true,
      accessTokenInCookie: true,
      trustedOrigins: [new URL(options.appUrl).origin],
    },
    // The SQL store: the counters are shared by every instance.
    rateLimits: { store: options.rateLimitStore },
    onEvent: logEvent(options.logger),

    // POST /auth/sign-up, with an optional name; the session starts at the
    // first login, once the address is verified.
    signUp: {
      mode: 'open',
      autoLogin: false,
      schema: (z) => ({ name: z.string().trim().min(1).max(100).optional() }),
    },
    emailVerification: { required: true },
    passwordReset: true,
    emailChange: true,
    // POST /auth/magic-link: a login link. A client that sends a PKCE
    // `codeChallenge` binds the link to its device: the `codeVerifier` is
    // then required to use it.
    magicLink: true,
    // POST /auth/token: the OAuth and SSO flows in body mode end with a
    // one-time code, exchanged with the PKCE verifier of the client.
    handoff: true,

    // Second factors: an authenticator app, a code by email, recovery codes,
    // and the devices that skip the second factor for 30 days.
    mfa: {
      totp: { issuer: 'SaaS example' },
      email: true,
      recoveryCodes: true,
      trustedDevices: true,
    },
    passkeys: createPasskeys({
      rpName: 'SaaS example',
      rpId: options.rpId,
      origins: [options.appUrl],
    }),
    ...(options.oauthProviders.length > 0 && {
      oauth: createOAuth({
        providers: options.oauthProviders,
        redirectBaseUrl: `${options.apiUrl}/auth`,
      }),
    }),
    sso: createTenantSso({
      tenants: options.tenants,
      apiUrl: options.apiUrl,
      replayStore: options.rateLimitStore,
      fetch: options.ssoFetch ?? createSafeFetch(),
    }),
  })
