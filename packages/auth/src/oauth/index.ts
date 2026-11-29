import { decodeJwt } from 'jose'
import {
  AuthorizationResponseError,
  authorizationCodeGrantRequest,
  calculatePKCECodeChallenge,
  ClientSecretBasic,
  ClientSecretPost,
  customFetch,
  discoveryRequest,
  generateRandomCodeVerifier,
  generateRandomNonce,
  generateRandomState,
  getValidatedIdTokenClaims,
  None,
  OperationProcessingError,
  processAuthorizationCodeResponse,
  processDiscoveryResponse,
  ResponseBodyError,
  UnsupportedOperationError,
  validateAuthResponse,
  WWWAuthenticateChallengeError,
  type AuthorizationServer,
  type Client,
  type ClientAuth,
  type TokenEndpointResponse,
} from 'oauth4webapi'
import { AuthError } from '../core/errors.js'
import {
  isOAuthProvider,
  type OAuthProvider,
  type OAuthProviderProfile,
} from './providers.js'
import type {
  OAuthFeature,
  OAuthProfile,
  ResolvedOAuthOptions,
} from './types.js'

export type {
  IdentityStore,
  NewIdentity,
  OAuthFeature,
  OAuthFlowSecrets,
  OAuthProfile,
  OAuthProviderInfo,
  OAuthProviderTokens,
  ResolvedOAuthOptions,
  StoredIdentity,
} from './types.js'

export {
  createAppleProvider,
  createGitHubProvider,
  createGoogleProvider,
  createMicrosoftProvider,
  createOAuth2Provider,
  createOidcProvider,
  type AppleProviderOptions,
  type GitHubProviderOptions,
  type GoogleProviderOptions,
  type MicrosoftProviderOptions,
  type OAuth2ProviderOptions,
  type OAuth2Server,
  type OAuthProvider,
  type OAuthProviderProfile,
  type OidcProviderOptions,
  type OidcServer,
} from './providers.js'

export interface OAuthOptions {
  /** The providers, with distinct ids. */
  providers: readonly OAuthProvider[]
  /**
   * Public URL of the auth routes (`https://api.example.com/auth`): the
   * callback of a provider is `<redirectBaseUrl>/oauth/<provider>/callback`.
   * `http` only for `localhost` and `127.0.0.1`.
   */
  redirectBaseUrl: string
  /** New users sign up through the providers. Defaults to `true`. */
  signUp?: boolean
  /**
   * `explicit` (default): a user links a provider from a session.
   * `verified_email`: a login links the account of the verified address.
   */
  linking?: 'explicit' | 'verified_email'
  /** Keeps the tokens of the providers, sealed. Defaults to `false`. */
  storeTokens?: boolean
}

const FN = 'createOAuth()'

const OPTIONS = [
  'providers',
  'redirectBaseUrl',
  'signUp',
  'linking',
  'storeTokens',
] satisfies (keyof OAuthOptions)[]

const LOOPBACK = ['localhost', '127.0.0.1']

const redirectBaseUrlOf = (value: unknown): string => {
  let url: URL | undefined
  try {
    url = typeof value === 'string' ? new URL(value) : undefined
  } catch {
    url = undefined
  }
  if (
    !url ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && LOOPBACK.includes(url.hostname))
    ) ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/.test(value as string)
  ) {
    throw new TypeError(
      `${FN}: redirectBaseUrl must be an https URL without query or hash, like "https://api.example.com/auth" (http for localhost only).`
    )
  }
  return url.href.replace(/\/+$/, '')
}

const booleanOf = (label: string, value: unknown, fallback: boolean) => {
  const result = value ?? fallback
  if (typeof result !== 'boolean') {
    throw new TypeError(`${FN}: ${label} must be a boolean.`)
  }
  return result
}

const resolveOptions = (input: OAuthOptions): ResolvedOAuthOptions => {
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`${FN}: options must be an object.`)
  }
  for (const key of Object.keys(input)) {
    if (!(OPTIONS as readonly string[]).includes(key)) {
      throw new TypeError(`${FN}: unknown option "${key}".`)
    }
  }
  if (!Array.isArray(input.providers) || input.providers.length === 0) {
    throw new TypeError(`${FN}: providers must be a non-empty list.`)
  }
  const ids = new Set<string>()
  for (const provider of input.providers) {
    if (!isOAuthProvider(provider)) {
      throw new TypeError(
        `${FN}: providers must be created by the provider factories, like createGoogleProvider().`
      )
    }
    if (ids.has(provider.id)) {
      throw new TypeError(`${FN}: provider "${provider.id}" is given twice.`)
    }
    ids.add(provider.id)
  }
  const linking = input.linking ?? 'explicit'
  if (linking !== 'explicit' && linking !== 'verified_email') {
    throw new TypeError(
      `${FN}: linking must be "explicit" or "verified_email".`
    )
  }
  return Object.freeze({
    signUp: booleanOf('signUp', input.signUp, true),
    linking,
    storeTokens: booleanOf('storeTokens', input.storeTokens, false),
    redirectBaseUrl: redirectBaseUrlOf(input.redirectBaseUrl),
  })
}

/**
 * The fetch of a provider: network errors and 5xx answers throw
 * `PROVIDER_UNAVAILABLE`.
 */
const reachable =
  (base: typeof fetch | undefined): typeof fetch =>
  async (input, init) => {
    let response: Response
    try {
      response = await (base ?? globalThis.fetch)(input, init)
    } catch (cause) {
      throw new AuthError('PROVIDER_UNAVAILABLE', { cause })
    }
    if (response.status >= 500) throw new AuthError('PROVIDER_UNAVAILABLE')
    return response
  }

/** The cause of `OAUTH_FAILED`: the errors of the protocol carry no token. */
const causeOf = (error: unknown): unknown => {
  if (
    error instanceof AuthorizationResponseError ||
    error instanceof ResponseBodyError
  ) {
    return new Error(`${error.message}: ${error.error}`)
  }
  if (
    error instanceof OperationProcessingError ||
    error instanceof UnsupportedOperationError ||
    error instanceof WWWAuthenticateChallengeError
  ) {
    return new Error(error.message)
  }
  return error
}

/** Runs a step of a flow: other errors than `AuthError` are `OAUTH_FAILED`. */
const guard = async <T>(step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (error) {
    if (error instanceof AuthError) throw error
    throw new AuthError('OAUTH_FAILED', { cause: causeOf(error) })
  }
}

/** Claims of the ID token of a token response, before its validation. */
const unverifiedIdTokenClaims = async (
  response: Response
): Promise<Record<string, unknown>> => {
  try {
    const body: unknown = await response.clone().json()
    const idToken =
      typeof body === 'object' && body !== null && 'id_token' in body
        ? body.id_token
        : undefined
    return typeof idToken === 'string' ? decodeJwt(idToken) : {}
  } catch {
    return {}
  }
}

const textOf = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

const profileOf = (
  profile: OAuthProviderProfile,
  tokens: TokenEndpointResponse
): OAuthProfile => {
  if (typeof profile?.subject !== 'string' || profile.subject === '') {
    throw new AuthError('OAUTH_FAILED')
  }
  const email =
    typeof profile.email === 'string'
      ? profile.email.trim().toLowerCase() || undefined
      : undefined
  return {
    subject: profile.subject,
    email,
    emailVerified: email !== undefined && profile.emailVerified === true,
    name: textOf(profile.name),
    picture: textOf(profile.picture),
    claims: { ...profile.claims },
    tokens: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt:
        tokens.expires_in === undefined
          ? undefined
          : Math.floor(Date.now() / 1000) + tokens.expires_in,
      scope: tokens.scope,
    },
  }
}

/**
 * The OAuth clients of `createAuth()`: social login with OpenID Connect
 * and OAuth 2 providers, with `oauth4webapi` (an optional peer dependency
 * of `@dotpress/auth`). Every flow uses PKCE, a state and, with OpenID
 * Connect, a nonce.
 *
 * @example
 * import {
 *   createGitHubProvider,
 *   createGoogleProvider,
 *   createOAuth,
 * } from '@dotpress/auth/oauth'
 *
 * const auth = createAuth({
 *   // …
 *   oauth: createOAuth({
 *     redirectBaseUrl: 'https://api.example.com/auth',
 *     providers: [
 *       createGoogleProvider({ clientId, clientSecret }),
 *       createGitHubProvider({ clientId: githubId, clientSecret: githubSecret }),
 *     ],
 *   }),
 * })
 */
export const createOAuth = (options: OAuthOptions): OAuthFeature => {
  const resolved = resolveOptions(options)
  const providers = new Map(
    options.providers.map((provider) => [
      provider.id,
      { provider, fetch: reachable(provider.fetch) },
    ])
  )
  const discovered = new Map<string, Promise<AuthorizationServer>>()

  const entryOf = (id: string) => {
    const entry = providers.get(id)
    if (!entry) throw new TypeError(`${FN}: unknown provider "${id}".`)
    return entry
  }

  const discover = async (
    provider: OAuthProvider,
    fetchFn: typeof fetch
  ): Promise<AuthorizationServer> => {
    const { server } = provider
    if (server.type === 'oauth2') {
      return {
        issuer: new URL(server.authorizationEndpoint).origin,
        authorization_endpoint: server.authorizationEndpoint,
        token_endpoint: server.tokenEndpoint,
      }
    }
    const response = await discoveryRequest(new URL(server.issuer), {
      [customFetch]: fetchFn,
    })
    return processDiscoveryResponse(
      new URL(server.metadataIssuer ?? server.issuer),
      response
    )
  }

  // Discovered once per provider; a failed discovery is retried.
  const serverOf = (id: string): Promise<AuthorizationServer> => {
    let pending = discovered.get(id)
    if (!pending) {
      const { provider, fetch: fetchFn } = entryOf(id)
      const loading = discover(provider, fetchFn)
      pending = loading
      discovered.set(id, loading)
      loading.catch(() => {
        if (discovered.get(id) === loading) discovered.delete(id)
      })
    }
    return pending
  }

  const clientAuthOf = async (
    provider: OAuthProvider,
    as: AuthorizationServer
  ): Promise<ClientAuth> => {
    const secret =
      typeof provider.clientSecret === 'function'
        ? await provider.clientSecret()
        : provider.clientSecret
    if (secret === undefined) return None()
    const methods = as.token_endpoint_auth_methods_supported
    const method =
      provider.tokenAuth ??
      (methods &&
      !methods.includes('client_secret_basic') &&
      methods.includes('client_secret_post')
        ? 'post'
        : 'basic')
    return method === 'post'
      ? ClientSecretPost(secret)
      : ClientSecretBasic(secret)
  }

  return {
    options: resolved,
    providers: Object.freeze(
      options.providers.map(({ id, responseMode }) =>
        Object.freeze({ id, responseMode })
      )
    ),

    createSecrets: () => ({
      state: generateRandomState(),
      nonce: generateRandomNonce(),
      codeVerifier: generateRandomCodeVerifier(),
    }),

    async authorizationUrl({ provider: id, redirectUri, secrets }) {
      const { provider } = entryOf(id)
      return guard(async () => {
        const as = await serverOf(id)
        if (!as.authorization_endpoint) throw new AuthError('OAUTH_FAILED')
        const url = new URL(as.authorization_endpoint)
        const parameters = url.searchParams
        parameters.set('client_id', provider.clientId)
        parameters.set('redirect_uri', redirectUri)
        parameters.set('response_type', 'code')
        parameters.set('scope', provider.scopes.join(' '))
        parameters.set('state', secrets.state)
        parameters.set(
          'code_challenge',
          await calculatePKCECodeChallenge(secrets.codeVerifier)
        )
        parameters.set('code_challenge_method', 'S256')
        if (provider.server.type === 'oidc') {
          parameters.set('nonce', secrets.nonce)
        }
        if (provider.responseMode === 'form_post') {
          parameters.set('response_mode', 'form_post')
        }
        return url
      })
    },

    async callback({ provider: id, redirectUri, parameters, secrets }) {
      const { provider, fetch: fetchFn } = entryOf(id)
      return guard(async () => {
        const as = await serverOf(id)
        const client: Client = { client_id: provider.clientId }
        const response = await authorizationCodeGrantRequest(
          as,
          client,
          await clientAuthOf(provider, as),
          validateAuthResponse(as, client, parameters, secrets.state),
          redirectUri,
          secrets.codeVerifier,
          { [customFetch]: fetchFn }
        )
        const { server } = provider
        if (server.type === 'oauth2') {
          const tokens = await processAuthorizationCodeResponse(
            as,
            client,
            response
          )
          return profileOf(
            await server.profile({
              accessToken: tokens.access_token,
              fetch: fetchFn,
            }),
            tokens
          )
        }
        const issuer = server.idTokenIssuer?.(
          await unverifiedIdTokenClaims(response)
        )
        const tokens = await processAuthorizationCodeResponse(
          issuer ? { ...as, issuer } : as,
          client,
          response,
          { expectedNonce: secrets.nonce, requireIdToken: true }
        )
        const claims = getValidatedIdTokenClaims(tokens)
        if (!claims) throw new AuthError('OAUTH_FAILED')
        return profileOf(server.profile({ ...claims }, parameters), tokens)
      })
    },
  }
}
