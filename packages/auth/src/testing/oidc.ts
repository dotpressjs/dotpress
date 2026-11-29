import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { randomToken, sha256, toBase64Url } from '../core/secrets.js'

/** Options of {@link createFakeOidcProvider}. */
export interface FakeOidcProviderOptions {
  /** Issuer of the provider. Defaults to `https://idp.example.com`. */
  issuer?: string
  /** Secret the token endpoint requires; any secret, or none, when omitted. */
  clientSecret?: string
}

/** The consent of a user, given to {@link FakeOidcProvider.authorize}. */
export interface FakeOidcAuthorizeInput {
  /** `sub` of the ID token. */
  subject: string
  email?: string
  /** `email_verified` of the ID token. Defaults to `true` with an email. */
  emailVerified?: boolean
  name?: string
  /** More claims of the ID token, over the others. */
  claims?: Record<string, unknown>
  /** Refuses the consent: the callback has this `error`, like `access_denied`. */
  error?: string
  /** `nonce` of the ID token, instead of the one of the request. */
  nonce?: string
  /** `state` of the callback, instead of the one of the request. */
  state?: string
}

/** An OpenID Connect provider in memory, for tests. */
export interface FakeOidcProvider {
  readonly issuer: string
  /**
   * Serves discovery, JWKS, token and userinfo endpoints: the `fetch` of
   * the provider factories.
   */
  readonly fetch: typeof fetch
  /**
   * Plays the consent of a user to an authorization URL: the parameters
   * of the callback (`code` and `state`, or `error` and `state`).
   */
  authorize(
    authorizationUrl: string | URL,
    input: FakeOidcAuthorizeInput
  ): URLSearchParams
  /** Every endpoint answers 503 while `true`. */
  setUnavailable(unavailable: boolean): void
}

interface CodeGrant {
  clientId: string
  redirectUri: string
  codeChallenge: string | undefined
  nonce: string | undefined
  scope: string
  claims: Record<string, unknown>
  expiresAt: number
  used: boolean
}

const FN = 'createFakeOidcProvider()'
const CODE_TTL_MS = 60_000
const ID_TOKEN_TTL_S = 300

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })

const oauthError = (error: string, status = 400) => json({ error }, status)

const formDecode = (value: string) =>
  decodeURIComponent(value.replaceAll('+', ' '))

/** Client id and secret of a token request: HTTP Basic, or the form. */
const clientOf = (request: Request, form: URLSearchParams) => {
  const authorization = request.headers.get('authorization')
  if (authorization?.startsWith('Basic ')) {
    const [id = '', secret = ''] = atob(authorization.slice(6)).split(':')
    return { clientId: formDecode(id), clientSecret: formDecode(secret) }
  }
  return {
    clientId: form.get('client_id') ?? '',
    clientSecret: form.get('client_secret') ?? undefined,
  }
}

/**
 * An OpenID Connect provider in memory, for tests: no network. Its
 * `fetch` serves the discovery, the JWKS, the token endpoint (client,
 * redirect URI, PKCE, single-use codes valid 60 seconds) and userinfo;
 * `authorize()` plays the consent of the user. ID tokens are RS256, dated
 * by `Date.now()`: fake timers apply.
 *
 * @example
 * const idp = createFakeOidcProvider()
 * const provider = createOidcProvider({
 *   id: 'idp',
 *   issuer: idp.issuer,
 *   clientId: 'app',
 *   clientSecret: 'secret',
 *   fetch: idp.fetch,
 * })
 * const start = await client.get('/auth/oauth/idp/start')
 * const parameters = idp.authorize(start.headers.get('location')!, {
 *   subject: 'u-42',
 *   email: 'ada@example.com',
 * })
 * await client.get(`/auth/oauth/idp/callback?${parameters}`)
 */
export const createFakeOidcProvider = (
  options: FakeOidcProviderOptions = {}
): FakeOidcProvider => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`${FN}: options must be an object.`)
  }
  for (const key of Object.keys(options)) {
    if (key !== 'issuer' && key !== 'clientSecret') {
      throw new TypeError(`${FN}: unknown option "${key}".`)
    }
  }
  const issuer = options.issuer ?? 'https://idp.example.com'
  let issuerUrl: URL | undefined
  try {
    issuerUrl = new URL(issuer)
  } catch {
    issuerUrl = undefined
  }
  if (
    issuerUrl?.protocol !== 'https:' ||
    issuerUrl.search !== '' ||
    issuerUrl.hash !== '' ||
    issuer.endsWith('/')
  ) {
    throw new TypeError(
      `${FN}: issuer must be an https URL without trailing slash, like "https://idp.example.com".`
    )
  }
  const { clientSecret } = options
  if (
    clientSecret !== undefined &&
    (typeof clientSecret !== 'string' || clientSecret === '')
  ) {
    throw new TypeError(`${FN}: clientSecret must be a non-empty string.`)
  }

  const endpoints = {
    discovery: `${issuer}/.well-known/openid-configuration`,
    authorization: `${issuer}/authorize`,
    token: `${issuer}/token`,
    userinfo: `${issuer}/userinfo`,
    jwks: `${issuer}/jwks`,
  }
  const kid = 'fake-oidc-key'
  const keys = generateKeyPair('RS256', { extractable: true })
  const codes = new Map<string, CodeGrant>()
  const accessTokens = new Map<string, Record<string, unknown>>()
  let unavailable = false

  const metadata = {
    issuer,
    authorization_endpoint: endpoints.authorization,
    token_endpoint: endpoints.token,
    userinfo_endpoint: endpoints.userinfo,
    jwks_uri: endpoints.jwks,
    response_types_supported: ['code'],
    response_modes_supported: ['query', 'form_post'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [
      'client_secret_basic',
      'client_secret_post',
      'none',
    ],
    scopes_supported: ['openid', 'email', 'profile'],
  }

  const token = async (request: Request) => {
    const form = new URLSearchParams(await request.text())
    if (form.get('grant_type') !== 'authorization_code') {
      return oauthError('unsupported_grant_type')
    }
    const client = clientOf(request, form)
    if (clientSecret !== undefined && client.clientSecret !== clientSecret) {
      return oauthError('invalid_client', 401)
    }
    const code = codes.get(form.get('code') ?? '')
    if (!code || code.used || code.expiresAt <= Date.now()) {
      return oauthError('invalid_grant')
    }
    code.used = true
    const verifier = form.get('code_verifier')
    if (
      client.clientId !== code.clientId ||
      form.get('redirect_uri') !== code.redirectUri ||
      (code.codeChallenge !== undefined &&
        (verifier === null ||
          toBase64Url(
            new Uint8Array(
              await crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(verifier)
              )
            )
          ) !== code.codeChallenge))
    ) {
      return oauthError('invalid_grant')
    }
    const now = Math.floor(Date.now() / 1000)
    const { privateKey } = await keys
    const idToken = await new SignJWT({
      ...code.claims,
      ...(code.nonce !== undefined && { nonce: code.nonce }),
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(code.clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + ID_TOKEN_TTL_S)
      .sign(privateKey)
    const accessToken = randomToken()
    accessTokens.set(await sha256(accessToken), code.claims)
    return json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: idToken,
      scope: code.scope,
    })
  }

  const userinfo = async (request: Request) => {
    const authorization = request.headers.get('authorization') ?? ''
    const claims = authorization.startsWith('Bearer ')
      ? accessTokens.get(await sha256(authorization.slice(7)))
      : undefined
    return claims ? json(claims) : oauthError('invalid_token', 401)
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    if (unavailable) return new Response('Unavailable', { status: 503 })
    const url = new URL(request.url)
    const endpoint = `${url.origin}${url.pathname}`
    if (request.method === 'GET' && endpoint === endpoints.discovery) {
      return json(metadata)
    }
    if (request.method === 'GET' && endpoint === endpoints.jwks) {
      const jwk = await exportJWK((await keys).publicKey)
      return json({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] })
    }
    if (request.method === 'POST' && endpoint === endpoints.token) {
      return token(request)
    }
    if (endpoint === endpoints.userinfo) return userinfo(request)
    return new Response('Not found', { status: 404 })
  }

  return {
    issuer,
    fetch: fakeFetch,

    authorize(authorizationUrl, input) {
      const url = new URL(authorizationUrl)
      if (`${url.origin}${url.pathname}` !== endpoints.authorization) {
        throw new Error(
          `${FN}: ${url.origin}${url.pathname} is not the authorization endpoint ${endpoints.authorization}.`
        )
      }
      const parameters = url.searchParams
      const clientId = parameters.get('client_id')
      const redirectUri = parameters.get('redirect_uri')
      if (parameters.get('response_type') !== 'code') {
        throw new Error(`${FN}: response_type must be "code".`)
      }
      if (!clientId || !redirectUri) {
        throw new Error(`${FN}: client_id and redirect_uri are required.`)
      }
      const codeChallenge = parameters.get('code_challenge') ?? undefined
      if (
        codeChallenge !== undefined &&
        parameters.get('code_challenge_method') !== 'S256'
      ) {
        throw new Error(`${FN}: code_challenge_method must be "S256".`)
      }
      const state = input.state ?? parameters.get('state') ?? undefined
      const callback = new URLSearchParams()
      if (input.error !== undefined) {
        callback.set('error', input.error)
      } else {
        const code = randomToken()
        codes.set(code, {
          clientId,
          redirectUri,
          codeChallenge,
          nonce: input.nonce ?? parameters.get('nonce') ?? undefined,
          scope: parameters.get('scope') ?? '',
          claims: {
            sub: input.subject,
            ...(input.email !== undefined && {
              email: input.email,
              email_verified: input.emailVerified ?? true,
            }),
            ...(input.name !== undefined && { name: input.name }),
            ...input.claims,
          },
          expiresAt: Date.now() + CODE_TTL_MS,
          used: false,
        })
        callback.set('code', code)
      }
      if (state !== undefined) callback.set('state', state)
      return callback
    },

    setUnavailable(value) {
      unavailable = value
    },
  }
}
