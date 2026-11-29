import {
  createLocalJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTVerifyGetKey,
} from 'jose'
import {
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
  processAuthorizationCodeResponse,
  processDiscoveryResponse,
  validateAuthResponse,
  type AuthorizationServer,
  type Client,
  type ClientAuth,
} from 'oauth4webapi'
import { AuthError } from '../core/errors.js'
import { protocolErrorCause, reachable } from '../oauth/http.js'
import type {
  OidcSsoConnection,
  SsoConnection,
  SsoFlow,
  SsoProfile,
  SsoProtocol,
} from './types.js'

const DEFAULT_SCOPES: readonly string[] = ['openid', 'email', 'profile']

/** Signature algorithms of an ID token: asymmetric only. */
const ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
]

/** `amr` values of a multi-factor authentication (RFC 8176). */
const MFA_METHODS = ['mfa', 'otp', 'hwk', 'swk']

/** Seconds of clock skew accepted on the ID token dates. */
const CLOCK_TOLERANCE_S = 30

/** Runs a step of a flow: other errors than `AuthError` are `SSO_ASSERTION_INVALID`. */
const guard = async <T>(step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (error) {
    if (error instanceof AuthError) throw error
    throw new AuthError('SSO_ASSERTION_INVALID', {
      cause: protocolErrorCause(error),
    })
  }
}

/** A value loaded once per key; a failed load is retried. */
const cached = <T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>
): Promise<T> => {
  let pending = cache.get(key)
  if (!pending) {
    const loading = load()
    pending = loading
    cache.set(key, loading)
    loading.catch(() => {
      if (cache.get(key) === loading) cache.delete(key)
    })
  }
  return pending
}

const oidcOf = (connection: SsoConnection): OidcSsoConnection => {
  if (connection.protocol !== 'oidc') {
    throw new TypeError(
      `createSso(): connection "${connection.id}" is not an OIDC connection.`
    )
  }
  return connection
}

const flowOf = (flow: SsoFlow | undefined) => {
  const state = flow?.state
  const nonce = flow?.nonce
  const codeVerifier = flow?.codeVerifier
  if (
    typeof state !== 'string' ||
    typeof nonce !== 'string' ||
    typeof codeVerifier !== 'string'
  ) {
    // A response without request: OIDC has no IdP-initiated login.
    throw new AuthError('SSO_ASSERTION_INVALID')
  }
  return { state, nonce, codeVerifier }
}

const profileOf = (claims: Record<string, unknown>): SsoProfile => {
  if (typeof claims.sub !== 'string' || claims.sub === '') {
    throw new AuthError('SSO_ASSERTION_INVALID')
  }
  const email =
    typeof claims.email === 'string'
      ? claims.email.trim().toLowerCase() || undefined
      : undefined
  const amr = claims.amr
  return {
    subject: claims.sub,
    email,
    name:
      typeof claims.name === 'string' && claims.name.trim() !== ''
        ? claims.name
        : undefined,
    emailVerified: email !== undefined && claims.email_verified === true,
    attributes: claims,
    mfa:
      Array.isArray(amr) &&
      amr.some(
        (method) => typeof method === 'string' && MFA_METHODS.includes(method)
      ),
  }
}

/**
 * The OpenID Connect protocol of `createSso()`: authorization code with
 * PKCE, state and nonce (`oauth4webapi`), and an ID token whose claims and
 * signature (the JWKS of the issuer) are checked. The discovery and the
 * JWKS are cached per issuer; an unknown key ID fetches the JWKS again.
 */
export const createOidcProtocol = (
  options: { fetch?: typeof fetch } = {}
): SsoProtocol => {
  const fetchFn = reachable(options.fetch)
  const servers = new Map<string, Promise<AuthorizationServer>>()
  const keySets = new Map<string, Promise<JWTVerifyGetKey>>()

  const serverOf = (issuer: string): Promise<AuthorizationServer> =>
    cached(servers, issuer, async () => {
      const url = new URL(issuer)
      const response = await discoveryRequest(url, {
        [customFetch]: fetchFn,
      })
      return processDiscoveryResponse(url, response)
    })

  const keySetOf = (as: AuthorizationServer): Promise<JWTVerifyGetKey> =>
    cached(keySets, as.issuer, async () => {
      if (!as.jwks_uri) {
        throw new Error('The IdP metadata has no jwks_uri.')
      }
      const response = await fetchFn(as.jwks_uri, {
        headers: { accept: 'application/json, application/jwk-set+json' },
      })
      if (!response.ok) {
        throw new Error(`The JWKS of the IdP answered ${response.status}.`)
      }
      return createLocalJWKSet(await response.json())
    })

  const verifySignature = async (
    as: AuthorizationServer,
    idToken: string,
    clientId: string
  ): Promise<void> => {
    const verifyOptions = {
      issuer: as.issuer,
      audience: clientId,
      algorithms: ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_S,
    }
    const keySet = keySetOf(as)
    try {
      await jwtVerify(idToken, await keySet, verifyOptions)
    } catch (error) {
      if (!(error instanceof joseErrors.JWKSNoMatchingKey)) throw error
      // A rotated key: the JWKS is fetched again, once.
      if (keySets.get(as.issuer) === keySet) keySets.delete(as.issuer)
      await jwtVerify(idToken, await keySetOf(as), verifyOptions)
    }
  }

  const clientAuthOf = (
    as: AuthorizationServer,
    secret: string
  ): ClientAuth => {
    const methods = as.token_endpoint_auth_methods_supported
    return methods &&
      !methods.includes('client_secret_basic') &&
      methods.includes('client_secret_post')
      ? ClientSecretPost(secret)
      : ClientSecretBasic(secret)
  }

  const protocol: SsoProtocol = {
    protocol: 'oidc',

    async start({ connection, urls }) {
      const oidc = oidcOf(connection)
      return guard(async () => {
        const as = await serverOf(oidc.issuer)
        if (!as.authorization_endpoint) {
          throw new Error('The IdP metadata has no authorization_endpoint.')
        }
        const flow = {
          state: generateRandomState(),
          nonce: generateRandomNonce(),
          codeVerifier: generateRandomCodeVerifier(),
        }
        const url = new URL(as.authorization_endpoint)
        const parameters = url.searchParams
        parameters.set('client_id', oidc.clientId)
        parameters.set('redirect_uri', urls.callback)
        parameters.set('response_type', 'code')
        parameters.set('scope', (oidc.scopes ?? DEFAULT_SCOPES).join(' '))
        parameters.set('state', flow.state)
        parameters.set('nonce', flow.nonce)
        parameters.set(
          'code_challenge',
          await calculatePKCECodeChallenge(flow.codeVerifier)
        )
        parameters.set('code_challenge_method', 'S256')
        return { url, flow }
      })
    },

    async finish({ connection, urls, parameters, flow }) {
      const oidc = oidcOf(connection)
      return guard(async () => {
        const secrets = flowOf(flow)
        const as = await serverOf(oidc.issuer)
        const client: Client = { client_id: oidc.clientId }
        const response = await authorizationCodeGrantRequest(
          as,
          client,
          clientAuthOf(as, oidc.clientSecret),
          validateAuthResponse(as, client, parameters, secrets.state),
          urls.callback,
          secrets.codeVerifier,
          { [customFetch]: fetchFn }
        )
        const tokens = await processAuthorizationCodeResponse(
          as,
          client,
          response,
          { expectedNonce: secrets.nonce, requireIdToken: true }
        )
        const claims = getValidatedIdTokenClaims(tokens)
        if (!claims || typeof tokens.id_token !== 'string') {
          throw new AuthError('SSO_ASSERTION_INVALID')
        }
        if (claims.azp !== undefined && claims.azp !== oidc.clientId) {
          throw new AuthError('SSO_ASSERTION_INVALID')
        }
        await verifySignature(as, tokens.id_token, oidc.clientId)
        return profileOf({ ...claims })
      })
    },
  }
  return Object.freeze(protocol)
}
