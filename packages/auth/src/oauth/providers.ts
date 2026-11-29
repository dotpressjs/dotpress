import { importPKCS8, SignJWT } from 'jose'
import type { OAuthProviderInfo } from './types.js'

/** The account of a user, as a provider gives it: Dotpress normalizes it. */
export interface OAuthProviderProfile {
  /** Account id at the provider. */
  subject: string
  email?: string
  /** The provider verified the address. Defaults to `false`. */
  emailVerified?: boolean
  name?: string
  picture?: string
  /** Raw profile of the provider. */
  claims?: Record<string, unknown>
}

/** An OpenID Connect server: discovered, its ID token gives the profile. */
export interface OidcServer {
  type: 'oidc'
  /** Issuer the discovery starts from. */
  issuer: string
  /** `issuer` of the discovered metadata, when it differs: a template. */
  metadataIssuer?: string
  /** Expected `iss` of an ID token, from its claims: multi-tenant servers. */
  idTokenIssuer?: (claims: Record<string, unknown>) => string | undefined
  /** Profile of the validated ID token claims and the callback parameters. */
  profile: (
    claims: Record<string, unknown>,
    parameters: URLSearchParams
  ) => OAuthProviderProfile
}

/** A plain OAuth 2 server: its API gives the profile. */
export interface OAuth2Server {
  type: 'oauth2'
  authorizationEndpoint: string
  tokenEndpoint: string
  profile: (input: {
    accessToken: string
    fetch: typeof fetch
  }) => Promise<OAuthProviderProfile>
}

/**
 * A provider of `createOAuth()`, created by `createGoogleProvider()`,
 * `createMicrosoftProvider()`, `createAppleProvider()`,
 * `createGitHubProvider()`, `createOidcProvider()` or
 * `createOAuth2Provider()`.
 */
export interface OAuthProvider extends OAuthProviderInfo {
  readonly clientId: string
  /** A secret, a secret per token request (Apple), or none (public client). */
  readonly clientSecret: string | (() => Promise<string>) | undefined
  /** Client authentication; `undefined`: the one the metadata supports. */
  readonly tokenAuth: 'basic' | 'post' | undefined
  readonly scopes: readonly string[]
  readonly fetch: typeof fetch | undefined
  readonly server: OidcServer | OAuth2Server
}

export interface OidcProviderOptions {
  /** Provider id, in the routes: lowercase letters, digits and `-`. */
  id: string
  /** Issuer URL: the discovery reads `<issuer>/.well-known/openid-configuration`. */
  issuer: string
  clientId: string
  /** Omitted: a public client, with PKCE only. */
  clientSecret?: string
  /** Defaults to `openid email profile`; must include `openid`. */
  scopes?: readonly string[]
  /** Reads the `email_verified` claim. Defaults to `true`; `false`: every address is unverified. */
  trustEmailVerified?: boolean
  /** Fetch of the requests to the provider: proxies, tests. */
  fetch?: typeof fetch
}

export interface GoogleProviderOptions {
  clientId: string
  clientSecret: string
  /** Defaults to `openid email profile`; must include `openid`. */
  scopes?: readonly string[]
  fetch?: typeof fetch
}

export interface MicrosoftProviderOptions {
  clientId: string
  clientSecret: string
  /**
   * `common` (default: work, school and personal accounts),
   * `organizations`, `consumers`, or a directory (tenant) ID.
   */
  tenant?: string
  /** Defaults to `openid email profile`; must include `openid`. */
  scopes?: readonly string[]
  fetch?: typeof fetch
}

export interface AppleProviderOptions {
  /** Services ID of the app. */
  clientId: string
  /** Team ID of the Apple developer account. */
  teamId: string
  /** ID of the Sign in with Apple key. */
  keyId: string
  /** The Sign in with Apple key: PKCS#8 PEM (`.p8` file). */
  privateKey: string
  /** Defaults to `name email`. */
  scopes?: readonly string[]
  fetch?: typeof fetch
}

export interface GitHubProviderOptions {
  clientId: string
  clientSecret: string
  /** Defaults to `read:user user:email`. */
  scopes?: readonly string[]
  fetch?: typeof fetch
}

export interface OAuth2ProviderOptions {
  /** Provider id, in the routes: lowercase letters, digits and `-`. */
  id: string
  authorizationEndpoint: string
  tokenEndpoint: string
  clientId: string
  /** Sent with HTTP Basic authentication. Omitted: a public client, with PKCE only. */
  clientSecret?: string
  scopes: readonly string[]
  /** Reads the account of the user from the API of the provider. */
  profile: (input: {
    accessToken: string
    /** The `fetch` option, or the global one. */
    fetch: typeof fetch
  }) => Promise<OAuthProviderProfile>
  fetch?: typeof fetch
}

const created = new WeakSet<object>()

/** A provider created by a factory of this module. */
export const isOAuthProvider = (value: unknown): value is OAuthProvider =>
  typeof value === 'object' && value !== null && created.has(value)

const register = (provider: OAuthProvider): OAuthProvider => {
  const frozen = Object.freeze({ ...provider, scopes: [...provider.scopes] })
  created.add(frozen)
  return frozen
}

const OIDC_SCOPES = ['openid', 'email', 'profile']
const PROVIDER_ID = /^[a-z0-9-]+$/
// A scope token of RFC 6749: printable ASCII but space, `"` and `\`.
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const APPLE_ID = /^[A-Z0-9]{10}$/

/** Validation of the options of a factory. */
const validator = (fn: string, input: unknown, known: readonly string[]) => {
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`${fn}: options must be an object.`)
  }
  for (const key of Object.keys(input)) {
    if (!known.includes(key)) {
      throw new TypeError(`${fn}: unknown option "${key}".`)
    }
  }
  const options = input as Record<string, unknown>

  const text = (name: string): string => {
    const value = options[name]
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError(`${fn}: ${name} must be a non-empty string.`)
    }
    return value
  }

  return {
    text,
    optionalText: (name: string): string | undefined =>
      options[name] === undefined ? undefined : text(name),
    id: (): string => {
      const value = options.id
      if (typeof value !== 'string' || !PROVIDER_ID.test(value)) {
        throw new TypeError(
          `${fn}: id must be lowercase letters, digits and "-", like "gitlab".`
        )
      }
      return value
    },
    https: (name: string): string => {
      const value = options[name]
      let url: URL | undefined
      try {
        url = typeof value === 'string' ? new URL(value) : undefined
      } catch {
        url = undefined
      }
      if (url?.protocol !== 'https:' || url.hash !== '') {
        throw new TypeError(
          `${fn}: ${name} must be an https URL, like "https://login.example.com".`
        )
      }
      return value as string
    },
    scopes: (fallback: readonly string[], openid: boolean): string[] => {
      const value = options.scopes ?? fallback
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every(
          (scope) => typeof scope === 'string' && SCOPE_TOKEN.test(scope)
        )
      ) {
        throw new TypeError(
          `${fn}: scopes must be a non-empty list of scopes, like ["openid", "email"].`
        )
      }
      if (openid && !value.includes('openid')) {
        throw new TypeError(`${fn}: scopes must include "openid".`)
      }
      return [...(value as string[])]
    },
    boolean: (name: string, fallback: boolean): boolean => {
      const value = options[name] ?? fallback
      if (typeof value !== 'boolean') {
        throw new TypeError(`${fn}: ${name} must be a boolean.`)
      }
      return value
    },
    fn: <T>(name: string): T => {
      if (typeof options[name] !== 'function') {
        throw new TypeError(`${fn}: ${name} must be a function.`)
      }
      return options[name] as T
    },
    fetch: (): typeof fetch | undefined => {
      const value = options.fetch
      if (value !== undefined && typeof value !== 'function') {
        throw new TypeError(`${fn}: fetch must be a function.`)
      }
      return value as typeof fetch | undefined
    },
  }
}

const stringClaim = (claims: Record<string, unknown>, name: string) => {
  const value = claims[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

const claimsProfile = (
  claims: Record<string, unknown>,
  emailVerified: boolean
): OAuthProviderProfile => ({
  subject: String(claims.sub),
  email: stringClaim(claims, 'email'),
  emailVerified,
  name: stringClaim(claims, 'name'),
  picture: stringClaim(claims, 'picture'),
  claims,
})

/**
 * An OpenID Connect provider, discovered from its issuer: Okta, Auth0,
 * Keycloak, GitLab… The profile comes from the ID token.
 *
 * @example
 * const gitlab = createOidcProvider({
 *   id: 'gitlab',
 *   issuer: 'https://gitlab.com',
 *   clientId: process.env.GITLAB_CLIENT_ID,
 *   clientSecret: process.env.GITLAB_CLIENT_SECRET,
 * })
 */
export const createOidcProvider = (
  options: OidcProviderOptions
): OAuthProvider => {
  const check = validator('createOidcProvider()', options, [
    'id',
    'issuer',
    'clientId',
    'clientSecret',
    'scopes',
    'trustEmailVerified',
    'fetch',
  ] satisfies (keyof OidcProviderOptions)[])
  const trust = check.boolean('trustEmailVerified', true)
  return register({
    id: check.id(),
    responseMode: 'query',
    clientId: check.text('clientId'),
    clientSecret: check.optionalText('clientSecret'),
    tokenAuth: undefined,
    scopes: check.scopes(OIDC_SCOPES, true),
    fetch: check.fetch(),
    server: {
      type: 'oidc',
      issuer: check.https('issuer'),
      profile: (claims) =>
        claimsProfile(claims, trust && claims.email_verified === true),
    },
  })
}

/**
 * Sign in with Google (OpenID Connect), id `google`.
 *
 * @example
 * const google = createGoogleProvider({
 *   clientId: process.env.GOOGLE_CLIENT_ID,
 *   clientSecret: process.env.GOOGLE_CLIENT_SECRET,
 * })
 */
export const createGoogleProvider = (
  options: GoogleProviderOptions
): OAuthProvider => {
  const check = validator('createGoogleProvider()', options, [
    'clientId',
    'clientSecret',
    'scopes',
    'fetch',
  ] satisfies (keyof GoogleProviderOptions)[])
  return register({
    id: 'google',
    responseMode: 'query',
    clientId: check.text('clientId'),
    clientSecret: check.text('clientSecret'),
    tokenAuth: undefined,
    scopes: check.scopes(OIDC_SCOPES, true),
    fetch: check.fetch(),
    server: {
      type: 'oidc',
      issuer: 'https://accounts.google.com',
      profile: (claims) =>
        claimsProfile(claims, claims.email_verified === true),
    },
  })
}

const MULTI_TENANT = ['common', 'organizations', 'consumers']

const microsoftIssuer = (tenant: string) =>
  `https://login.microsoftonline.com/${tenant}/v2.0`

/**
 * Sign in with Microsoft (Microsoft Entra ID, OpenID Connect), id
 * `microsoft`. Multi-tenant apps check the issuer of each ID token
 * against its tenant (`tid`). An address is verified only with the
 * `xms_edov` optional claim (`true`): configure it in the app
 * registration.
 *
 * @example
 * const microsoft = createMicrosoftProvider({
 *   clientId: process.env.MICROSOFT_CLIENT_ID,
 *   clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
 * })
 */
export const createMicrosoftProvider = (
  options: MicrosoftProviderOptions
): OAuthProvider => {
  const fn = 'createMicrosoftProvider()'
  const check = validator(fn, options, [
    'clientId',
    'clientSecret',
    'tenant',
    'scopes',
    'fetch',
  ] satisfies (keyof MicrosoftProviderOptions)[])
  const tenant = options.tenant ?? 'common'
  if (
    typeof tenant !== 'string' ||
    !(MULTI_TENANT.includes(tenant) || GUID.test(tenant))
  ) {
    throw new TypeError(
      `${fn}: tenant must be "common", "organizations", "consumers" or a directory (tenant) ID.`
    )
  }
  const multiTenant = MULTI_TENANT.includes(tenant)
  return register({
    id: 'microsoft',
    responseMode: 'query',
    clientId: check.text('clientId'),
    clientSecret: check.text('clientSecret'),
    tokenAuth: undefined,
    scopes: check.scopes(OIDC_SCOPES, true),
    fetch: check.fetch(),
    server: {
      type: 'oidc',
      issuer: microsoftIssuer(tenant),
      // The metadata of the multi-tenant endpoints has a templated issuer:
      // each ID token has the issuer of the tenant of the user.
      ...(multiTenant && {
        metadataIssuer: microsoftIssuer('{tenantid}'),
        idTokenIssuer: (claims: Record<string, unknown>) =>
          typeof claims.tid === 'string' && GUID.test(claims.tid)
            ? microsoftIssuer(claims.tid)
            : undefined,
      }),
      profile: (claims) => claimsProfile(claims, claims.xms_edov === true),
    },
  })
}

const APPLE_ISSUER = 'https://appleid.apple.com'

/** A JSON object, `undefined` for any other value. */
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

/** Name of the `user` form field Apple posts on the first login. */
const appleName = (parameters: URLSearchParams) => {
  const user = parameters.get('user')
  if (!user) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(user)
  } catch {
    return undefined
  }
  const name = recordOf(recordOf(parsed)?.name)
  const full = [name?.firstName, name?.lastName]
    .filter((part) => typeof part === 'string')
    .join(' ')
    .trim()
  return full === '' ? undefined : full
}

/**
 * Sign in with Apple, id `apple`. Apple posts the callback (`form_post`)
 * and gives the name of the user on the first login only. The client
 * secret is a JWT signed with the key of the app at each token request.
 *
 * @example
 * const apple = createAppleProvider({
 *   clientId: 'com.example.notes.web',
 *   teamId: 'A1B2C3D4E5',
 *   keyId: 'F6G7H8I9J0',
 *   privateKey: process.env.APPLE_PRIVATE_KEY,
 * })
 */
export const createAppleProvider = (
  options: AppleProviderOptions
): OAuthProvider => {
  const fn = 'createAppleProvider()'
  const check = validator(fn, options, [
    'clientId',
    'teamId',
    'keyId',
    'privateKey',
    'scopes',
    'fetch',
  ] satisfies (keyof AppleProviderOptions)[])
  const clientId = check.text('clientId')
  for (const name of ['teamId', 'keyId'] as const) {
    if (typeof options[name] !== 'string' || !APPLE_ID.test(options[name])) {
      throw new TypeError(
        `${fn}: ${name} must be the 10 characters ID of Apple, like "A1B2C3D4E5".`
      )
    }
  }
  const { teamId, keyId } = options
  const privateKey = check.text('privateKey')
  if (!privateKey.includes('-----BEGIN PRIVATE KEY-----')) {
    throw new TypeError(`${fn}: privateKey must be a PKCS#8 PEM key (.p8).`)
  }
  let key: Promise<CryptoKey> | undefined
  const clientSecret = async () => {
    key ??= importPKCS8(privateKey, 'ES256')
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keyId })
      .setIssuer(teamId)
      .setSubject(clientId)
      .setAudience(APPLE_ISSUER)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(await key)
  }
  return register({
    id: 'apple',
    responseMode: 'form_post',
    clientId,
    clientSecret,
    tokenAuth: 'post',
    scopes: check.scopes(['name', 'email'], false),
    fetch: check.fetch(),
    server: {
      type: 'oidc',
      issuer: APPLE_ISSUER,
      profile: (claims, parameters) => ({
        ...claimsProfile(
          claims,
          claims.email_verified === true || claims.email_verified === 'true'
        ),
        name: appleName(parameters),
      }),
    },
  })
}

const GITHUB_API = 'https://api.github.com'

const githubGet = async (
  fetchFn: typeof fetch,
  accessToken: string,
  path: string
): Promise<unknown> => {
  const response = await fetchFn(`${GITHUB_API}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'dotpress-auth',
      'x-github-api-version': '2022-11-28',
    },
  })
  if (!response.ok) {
    throw new Error(`GitHub API: GET ${path} answered ${response.status}.`)
  }
  return response.json()
}

const githubProfile = async ({
  accessToken,
  fetch: fetchFn,
}: {
  accessToken: string
  fetch: typeof fetch
}): Promise<OAuthProviderProfile> => {
  const [user, emails] = await Promise.all([
    githubGet(fetchFn, accessToken, '/user'),
    githubGet(fetchFn, accessToken, '/user/emails'),
  ])
  const claims = recordOf(user)
  const id = claims?.id
  if (!claims || (typeof id !== 'number' && typeof id !== 'string')) {
    throw new Error('GitHub API: /user has no id.')
  }
  const primary = (Array.isArray(emails) ? emails : [])
    .map(recordOf)
    .find((item) => item?.primary === true && typeof item.email === 'string')
  return {
    subject: String(id),
    email: primary
      ? stringClaim(primary, 'email')
      : stringClaim(claims, 'email'),
    emailVerified: primary?.verified === true,
    name: stringClaim(claims, 'name') ?? stringClaim(claims, 'login'),
    picture: stringClaim(claims, 'avatar_url'),
    claims,
  }
}

/**
 * Sign in with GitHub (OAuth 2), id `github`. The address is the primary
 * one, verified when GitHub verified it.
 *
 * @example
 * const github = createGitHubProvider({
 *   clientId: process.env.GITHUB_CLIENT_ID,
 *   clientSecret: process.env.GITHUB_CLIENT_SECRET,
 * })
 */
export const createGitHubProvider = (
  options: GitHubProviderOptions
): OAuthProvider => {
  const check = validator('createGitHubProvider()', options, [
    'clientId',
    'clientSecret',
    'scopes',
    'fetch',
  ] satisfies (keyof GitHubProviderOptions)[])
  return register({
    id: 'github',
    responseMode: 'query',
    clientId: check.text('clientId'),
    clientSecret: check.text('clientSecret'),
    tokenAuth: 'post',
    scopes: check.scopes(['read:user', 'user:email'], false),
    fetch: check.fetch(),
    server: {
      type: 'oauth2',
      authorizationEndpoint: 'https://github.com/login/oauth/authorize',
      tokenEndpoint: 'https://github.com/login/oauth/access_token',
      profile: githubProfile,
    },
  })
}

/**
 * A plain OAuth 2 provider: authorization code with PKCE, and a `profile`
 * function that reads the account of the user from its API.
 *
 * @example
 * const discord = createOAuth2Provider({
 *   id: 'discord',
 *   authorizationEndpoint: 'https://discord.com/oauth2/authorize',
 *   tokenEndpoint: 'https://discord.com/api/oauth2/token',
 *   clientId: process.env.DISCORD_CLIENT_ID,
 *   clientSecret: process.env.DISCORD_CLIENT_SECRET,
 *   scopes: ['identify', 'email'],
 *   profile: async ({ accessToken, fetch }) => {
 *     const response = await fetch('https://discord.com/api/users/@me', {
 *       headers: { authorization: `Bearer ${accessToken}` },
 *     })
 *     const user = await response.json()
 *     return { subject: user.id, email: user.email, emailVerified: user.verified }
 *   },
 * })
 */
export const createOAuth2Provider = (
  options: OAuth2ProviderOptions
): OAuthProvider => {
  const check = validator('createOAuth2Provider()', options, [
    'id',
    'authorizationEndpoint',
    'tokenEndpoint',
    'clientId',
    'clientSecret',
    'scopes',
    'profile',
    'fetch',
  ] satisfies (keyof OAuth2ProviderOptions)[])
  return register({
    id: check.id(),
    responseMode: 'query',
    clientId: check.text('clientId'),
    clientSecret: check.optionalText('clientSecret'),
    tokenAuth: 'basic',
    scopes: check.scopes([], false),
    fetch: check.fetch(),
    server: {
      type: 'oauth2',
      authorizationEndpoint: check.https('authorizationEndpoint'),
      tokenEndpoint: check.https('tokenEndpoint'),
      profile: check.fn<OAuth2ProviderOptions['profile']>('profile'),
    },
  })
}
