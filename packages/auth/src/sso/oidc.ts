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

/** Time limit of a request to an IdP, its body included. */
const REQUEST_TIMEOUT_MS = 5_000

/** Largest body read from an IdP (discovery, JWKS, token answer). */
const MAX_BODY_BYTES = 256 * 1024

/** The discovery and the JWKS of an issuer are loaded again after an hour. */
const CACHE_TTL_MS = 60 * 60 * 1000

/** Issuers kept in each cache: the oldest go first. */
const CACHE_MAX_ENTRIES = 100

/** Statuses whose responses have no body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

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

/** The body of a response, read up to `MAX_BODY_BYTES`. */
const cappedBody = async (
  response: Response
): Promise<Uint8Array<ArrayBuffer> | null> => {
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    await response.body?.cancel()
    throw new Error('The answer of the IdP is too large.')
  }
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      throw new Error('The answer of the IdP is too large.')
    }
    chunks.push(value)
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

/**
 * The requests to the IdPs, whose URLs come from tenants: no redirect
 * followed, `REQUEST_TIMEOUT_MS`, a body of `MAX_BODY_BYTES` at most.
 * The private addresses are left to the `fetch` of `createSso()`.
 */
const limited =
  (base: typeof fetch | undefined): typeof fetch =>
  async (input, init) => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const response = await (base ?? globalThis.fetch)(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    })
    const body = await cappedBody(response)
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }

interface CacheEntry<T> {
  readonly value: Promise<T>
  /** Milliseconds since the epoch. */
  readonly expiresAt: number
}

/**
 * A value loaded once per key for `CACHE_TTL_MS`, in a cache of
 * `CACHE_MAX_ENTRIES` keys; a failed load is retried.
 */
const cached = <T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  load: () => Promise<T>
): Promise<T> => {
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && hit.expiresAt > now) return hit.value
  cache.delete(key)
  if (cache.size >= CACHE_MAX_ENTRIES) {
    for (const [stale, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(stale)
    }
    // Map iteration follows insertion order: the oldest loads first.
    for (const oldest of cache.keys()) {
      if (cache.size < CACHE_MAX_ENTRIES) break
      cache.delete(oldest)
    }
  }
  const entry = { value: load(), expiresAt: now + CACHE_TTL_MS }
  cache.set(key, entry)
  entry.value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key)
  })
  return entry.value
}

/** Drops the cached value of a key, unless another load replaced it. */
const forget = <T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: Promise<T>
) => {
  if (cache.get(key)?.value === value) cache.delete(key)
}

/** The `jwks_uri` of a discovery: an https URL without credentials. */
const jwksUriOf = (as: AuthorizationServer): URL => {
  let url: URL | undefined
  try {
    url = as.jwks_uri ? new URL(as.jwks_uri) : undefined
  } catch {
    url = undefined
  }
  if (
    url?.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error('The IdP metadata has no https jwks_uri.')
  }
  return url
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

/**
 * The profile of the claims of an ID token: with `trustEmail`, an email
 * without `email_verified` claim counts as verified.
 */
const profileOf = (
  claims: Record<string, unknown>,
  trustEmail: boolean
): SsoProfile => {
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
    emailVerified:
      email !== undefined &&
      (claims.email_verified === true ||
        (trustEmail && claims.email_verified === undefined)),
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
 * JWKS are cached per issuer for an hour; an unknown key ID fetches the
 * JWKS again. The requests to the IdPs follow no redirect, time out after
 * 5 seconds and read 256 KiB at most; the JWKS is fetched over https only.
 */
export const createOidcProtocol = (
  options: { fetch?: typeof fetch } = {}
): SsoProtocol => {
  const fetchFn = reachable(limited(options.fetch))
  const servers = new Map<string, CacheEntry<AuthorizationServer>>()
  const keySets = new Map<string, CacheEntry<JWTVerifyGetKey>>()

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
      const response = await fetchFn(jwksUriOf(as), {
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
      forget(keySets, as.issuer, keySet)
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
        return profileOf({ ...claims }, oidc.trustEmail === true)
      })
    },
  }
  return Object.freeze(protocol)
}
