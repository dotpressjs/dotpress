import { createHash } from 'node:crypto'
import { createMemoryRateLimitStore } from '@dotpress/core'
import {
  decodeJwt,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError } from '../src/core/errors.js'
import {
  createSso,
  ssoRejected,
  type OidcSsoConnection,
  type SamlSsoConnection,
  type SsoConnection,
  type SsoFeature,
  type SsoOptions,
  type SsoProtocol,
  type SsoUrls,
} from '../src/sso/index.js'
import {
  createFakeOidcProvider,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
} from '../src/testing/oidc.js'

const NOW = new Date('2030-01-01T10:00:00Z')
const BASE_URL = 'https://api.example.com/auth'
const URLS: SsoUrls = {
  callback: `${BASE_URL}/sso/acme/callback`,
  entityId: `${BASE_URL}/sso/acme/metadata`,
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

const s256 = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url')

const oidcConnection = (
  idp: FakeOidcProvider,
  overrides: Partial<OidcSsoConnection> = {}
): OidcSsoConnection => ({
  id: 'acme',
  protocol: 'oidc',
  issuer: idp.issuer,
  clientId: 'app',
  clientSecret: 'secret',
  enabled: true,
  ...overrides,
})

const samlConnection: SamlSsoConnection = {
  id: 'globex',
  protocol: 'saml',
  idpEntityId: 'https://saml.example.com/entity',
  idpSsoUrl: 'https://saml.example.com/sso',
  idpCertificates: ['MIIC...'],
  enabled: true,
}

const resolveUser = async () => ({ userId: 'u-1' })

const setup = (
  options: Partial<SsoOptions> = {},
  connection: Partial<OidcSsoConnection> = {}
) => {
  const idp = createFakeOidcProvider({ clientSecret: 'secret' })
  const sso = createSso({
    connections: [oidcConnection(idp, connection)],
    resolveUser,
    baseUrl: BASE_URL,
    fetch: idp.fetch,
    ...options,
  } as SsoOptions)
  return { idp, sso }
}

const connectionOf = async (sso: SsoFeature, id = 'acme') => {
  const connection = await sso.findConnection(id)
  if (!connection) throw new Error(`No connection "${id}".`)
  return connection
}

const remember = async () => true

const login = async (
  sso: SsoFeature,
  idp: FakeOidcProvider,
  input: FakeOidcAuthorizeInput = { subject: 'u-42' }
) => {
  const connection = await connectionOf(sso)
  const protocol = sso.protocolOf(connection)
  const { url, flow } = await protocol.start({ connection, urls: URLS })
  const parameters = idp.authorize(url, input)
  return protocol.finish({
    connection,
    urls: URLS,
    parameters,
    flow,
    remember,
  })
}

const failure = async (promise: Promise<unknown>): Promise<AuthError> => {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(AuthError)
  return error as AuthError
}

/** Changes of the answers of the fake IdP, read at each request. */
interface Tampering {
  /** The ID token is signed again by the other key, with these claims. */
  resign?: { claims?: Record<string, unknown>; kid?: string }
  /** The ID token has no signature (`alg: none`). */
  unsigned?: boolean
  /** The JWKS publishes the other key, with this kid. */
  publish?: string
  /** The metadata lists only `client_secret_post`. */
  postOnly?: boolean
}

const otherKey = generateKeyPair('RS256', { extractable: true })

const base64Url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

const tamperedFetch = (
  idp: FakeOidcProvider,
  tampering: Tampering,
  requests: Request[] = []
): typeof fetch => {
  return async (input, init) => {
    const request = new Request(input, init)
    requests.push(request.clone())
    const { pathname } = new URL(request.url)
    const response = await idp.fetch(request)
    if (!response.ok) return response
    if (
      pathname === '/.well-known/openid-configuration' &&
      tampering.postOnly
    ) {
      const metadata = (await response.json()) as Record<string, unknown>
      return Response.json({
        ...metadata,
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      })
    }
    if (pathname === '/jwks' && tampering.publish !== undefined) {
      const jwks = (await response.json()) as JSONWebKeySet
      const jwk = await exportJWK((await otherKey).publicKey)
      return Response.json({
        keys: [
          ...jwks.keys,
          { ...jwk, kid: tampering.publish, alg: 'RS256', use: 'sig' },
        ],
      })
    }
    if (pathname !== '/token' || !(tampering.resign || tampering.unsigned)) {
      return response
    }
    const body = (await response.json()) as { id_token: string }
    const claims = { ...decodeJwt(body.id_token), ...tampering.resign?.claims }
    const idToken = tampering.unsigned
      ? `${base64Url({ alg: 'none' })}.${base64Url(claims)}.`
      : await new SignJWT(claims)
          .setProtectedHeader({
            alg: 'RS256',
            kid: tampering.resign?.kid ?? 'fake-oidc-key',
          })
          .sign((await otherKey).privateKey)
    return Response.json({ ...body, id_token: idToken })
  }
}

const tamperedSetup = (tampering: Tampering, requests: Request[] = []) => {
  const idp = createFakeOidcProvider({ clientSecret: 'secret' })
  const sso = createSso({
    connections: [oidcConnection(idp)],
    resolveUser,
    baseUrl: BASE_URL,
    fetch: tamperedFetch(idp, tampering, requests),
  })
  return { idp, sso }
}

const jwksRequests = (requests: Request[]) =>
  requests.filter((request) => new URL(request.url).pathname === '/jwks').length

describe('createSso() with an OpenID Connect connection', () => {
  it('builds the authorization URL with PKCE, state and nonce', async () => {
    const { sso } = setup()
    const connection = await connectionOf(sso)
    const { url, flow } = await sso
      .protocolOf(connection)
      .start({ connection, urls: URLS })

    expect(`${url.origin}${url.pathname}`).toBe(
      'https://idp.example.com/authorize'
    )
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'app',
      redirect_uri: URLS.callback,
      response_type: 'code',
      scope: 'openid email profile',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: s256(flow.codeVerifier ?? ''),
      code_challenge_method: 'S256',
    })
    expect(Object.keys(flow).sort()).toEqual(['codeVerifier', 'nonce', 'state'])
  })

  it('asks for the scopes of the connection', async () => {
    const { sso } = setup({}, { scopes: ['openid', 'email'] })
    const connection = await connectionOf(sso)
    const { url } = await sso
      .protocolOf(connection)
      .start({ connection, urls: URLS })

    expect(url.searchParams.get('scope')).toBe('openid email')
  })

  it('gives the profile of the ID token, with a normalized address', async () => {
    const { idp, sso } = setup()
    const profile = await login(sso, idp, {
      subject: 'u-42',
      email: '  Ada@Example.COM ',
      name: 'Ada Lovelace',
      claims: { groups: ['admins'] },
    })

    expect(profile).toEqual({
      subject: 'u-42',
      email: 'ada@example.com',
      emailVerified: true,
      name: 'Ada Lovelace',
      attributes: expect.objectContaining({
        sub: 'u-42',
        iss: idp.issuer,
        aud: 'app',
        groups: ['admins'],
      }),
      mfa: false,
    })
  })

  it('reads email_verified and the MFA of amr', async () => {
    const { idp, sso } = setup()

    const unverified = await login(sso, idp, {
      subject: 'u-42',
      email: 'ada@example.com',
      emailVerified: false,
      claims: { amr: ['pwd', 'mfa'] },
    })
    expect(unverified).toMatchObject({ emailVerified: false, mfa: true })

    const hardwareKey = await login(sso, idp, {
      subject: 'u-42',
      claims: { amr: ['hwk'] },
    })
    expect(hardwareKey).toMatchObject({
      email: undefined,
      emailVerified: false,
      name: undefined,
      mfa: true,
    })

    const password = await login(sso, idp, {
      subject: 'u-42',
      claims: { amr: ['pwd'] },
    })
    expect(password.mfa).toBe(false)
  })

  it('rejects a callback of another state', async () => {
    const { idp, sso } = setup()
    const error = await failure(
      login(sso, idp, { subject: 'u-42', state: 'other' })
    )
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects an ID token of another nonce', async () => {
    const { idp, sso } = setup()
    const error = await failure(
      login(sso, idp, { subject: 'u-42', nonce: 'other' })
    )
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects a refused consent', async () => {
    const { idp, sso } = setup()
    const error = await failure(
      login(sso, idp, { subject: 'u-42', error: 'access_denied' })
    )
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects a callback without flow (IdP-initiated)', async () => {
    const { sso } = setup()
    const connection = await connectionOf(sso)
    const error = await failure(
      sso.protocolOf(connection).finish({
        connection,
        urls: URLS,
        parameters: new URLSearchParams({ code: 'code', state: 'state' }),
        flow: undefined,
        remember,
      })
    )
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects an ID token of another audience', async () => {
    const { idp, sso } = tamperedSetup({
      resign: { claims: { aud: 'other-app' } },
      publish: 'fake-oidc-key',
    })
    const error = await failure(login(sso, idp))
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects an ID token of another authorized party', async () => {
    const { idp, sso } = tamperedSetup({
      resign: { claims: { azp: 'other-app' }, kid: 'other' },
      publish: 'other',
    })
    const error = await failure(login(sso, idp))
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects an ID token signed by another key', async () => {
    const { idp, sso } = tamperedSetup({ resign: {} })
    const error = await failure(login(sso, idp))
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('rejects an unsigned ID token', async () => {
    const { idp, sso } = tamperedSetup({ unsigned: true })
    const error = await failure(login(sso, idp))
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
  })

  it('fetches the JWKS once more for an unknown key ID', async () => {
    const requests: Request[] = []
    const { idp, sso } = tamperedSetup({ resign: { kid: 'unknown' } }, requests)

    const error = await failure(login(sso, idp))
    expect(error.code).toBe('SSO_ASSERTION_INVALID')
    expect(jwksRequests(requests)).toBe(2)
  })

  it('verifies an ID token of a rotated key', async () => {
    const requests: Request[] = []
    const tampering: Tampering = {}
    const { idp, sso } = tamperedSetup(tampering, requests)
    await login(sso, idp)
    await login(sso, idp)
    expect(jwksRequests(requests)).toBe(1)

    tampering.resign = { kid: 'rotated' }
    tampering.publish = 'rotated'
    expect((await login(sso, idp)).subject).toBe('u-42')
    expect(jwksRequests(requests)).toBe(2)
  })

  it('discovers once per issuer', async () => {
    const requests: Request[] = []
    const { idp, sso } = tamperedSetup({}, requests)
    await login(sso, idp)
    await login(sso, idp)

    const discoveries = requests.filter((request) =>
      request.url.endsWith('/.well-known/openid-configuration')
    )
    expect(discoveries).toHaveLength(1)
  })

  it('discovers and fetches the JWKS again after an hour', async () => {
    const requests: Request[] = []
    const { idp, sso } = tamperedSetup({}, requests)
    await login(sso, idp)
    vi.setSystemTime(new Date(NOW.getTime() + 61 * 60_000))
    await login(sso, idp)

    const discoveries = requests.filter((request) =>
      request.url.endsWith('/.well-known/openid-configuration')
    )
    expect(discoveries).toHaveLength(2)
    expect(jwksRequests(requests)).toBe(2)
  })

  it('follows no redirect and gives every request a time limit', async () => {
    const inits: (RequestInit | undefined)[] = []
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const sso = createSso({
      connections: [oidcConnection(idp)],
      resolveUser,
      baseUrl: BASE_URL,
      fetch: async (input, init) => {
        inits.push(init)
        return idp.fetch(new Request(input, init))
      },
    })
    await login(sso, idp)
    expect(inits.length).toBeGreaterThan(2)
    for (const init of inits) {
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
  })

  it('refuses a JWKS without https or larger than 256 KiB', async () => {
    const jwksAt = (jwksUri: string, body?: string) => {
      const idp = createFakeOidcProvider({ clientSecret: 'secret' })
      const fetched: string[] = []
      const sso = createSso({
        connections: [oidcConnection(idp)],
        resolveUser,
        baseUrl: BASE_URL,
        fetch: async (input, init) => {
          const request = new Request(input, init)
          fetched.push(request.url)
          if (request.url === jwksUri && body !== undefined) {
            return new Response(body)
          }
          const response = await idp.fetch(request)
          if (!request.url.endsWith('/.well-known/openid-configuration')) {
            return response
          }
          const metadata = (await response.json()) as Record<string, unknown>
          return Response.json({ ...metadata, jwks_uri: jwksUri })
        },
      })
      return { idp, sso, fetched }
    }

    const plain = jwksAt('http://169.254.169.254/jwks')
    expect((await failure(login(plain.sso, plain.idp))).code).toBe(
      'SSO_ASSERTION_INVALID'
    )
    expect(plain.fetched).not.toContain('http://169.254.169.254/jwks')

    const large = jwksAt(
      'https://idp.example.com/big-jwks',
      JSON.stringify({ keys: [], padding: 'x'.repeat(300 * 1024) })
    )
    expect((await failure(login(large.sso, large.idp))).code).toBe(
      'PROVIDER_UNAVAILABLE'
    )
  })

  it('authenticates with client_secret_basic by default', async () => {
    const requests: Request[] = []
    const { idp, sso } = tamperedSetup({}, requests)
    await login(sso, idp)

    const token = requests.find((request) => request.url.endsWith('/token'))
    expect(token?.headers.get('authorization')).toMatch(/^Basic /)
    expect(new URLSearchParams(await token?.text()).has('client_secret')).toBe(
      false
    )
  })

  it('authenticates with client_secret_post when the IdP lists only it', async () => {
    const requests: Request[] = []
    const { idp, sso } = tamperedSetup({ postOnly: true }, requests)
    await login(sso, idp)

    const token = requests.find((request) => request.url.endsWith('/token'))
    expect(token?.headers.get('authorization')).toBeNull()
    expect(new URLSearchParams(await token?.text()).get('client_secret')).toBe(
      'secret'
    )
  })

  it('answers PROVIDER_UNAVAILABLE on 503, and discovers again after', async () => {
    const { idp, sso } = setup()
    const connection = await connectionOf(sso)
    const protocol = sso.protocolOf(connection)

    idp.setUnavailable(true)
    const error = await failure(protocol.start({ connection, urls: URLS }))
    expect(error.code).toBe('PROVIDER_UNAVAILABLE')

    idp.setUnavailable(false)
    const { url, flow } = await protocol.start({ connection, urls: URLS })
    const parameters = idp.authorize(url, { subject: 'u-42' })
    idp.setUnavailable(true)
    const tokenError = await failure(
      protocol.finish({ connection, urls: URLS, parameters, flow, remember })
    )
    expect(tokenError.code).toBe('PROVIDER_UNAVAILABLE')
  })

  it('answers PROVIDER_UNAVAILABLE on a network error', async () => {
    const { idp, sso } = setup({
      fetch: async () => {
        throw new TypeError('fetch failed')
      },
    })
    const error = await failure(login(sso, idp))
    expect(error.code).toBe('PROVIDER_UNAVAILABLE')
  })
})

describe('createSso() connections', () => {
  it('finds the enabled connections only', async () => {
    const idp = createFakeOidcProvider()
    const sso = createSso({
      connections: [
        oidcConnection(idp),
        oidcConnection(idp, { id: 'off', enabled: false }),
      ],
      resolveUser,
      baseUrl: BASE_URL,
    })

    expect(await sso.findConnection('acme')).toEqual(oidcConnection(idp))
    expect(await sso.findConnection('off')).toBeUndefined()
    expect(await sso.findConnection('nope')).toBeUndefined()
    expect(await sso.findConnection('../acme')).toBeUndefined()
  })

  it('loads and checks the connections of findConnection', async () => {
    const idp = createFakeOidcProvider()
    const rows = new Map<string, unknown>([
      ['acme', oidcConnection(idp)],
      ['off', oidcConnection(idp, { id: 'off', enabled: false })],
      [
        'broken',
        { ...oidcConnection(idp, { id: 'broken' }), clientSecret: '' },
      ],
      ['moved', oidcConnection(idp, { id: 'elsewhere' })],
    ])
    const findConnection = vi.fn(
      async (id: string) => rows.get(id) as SsoConnection | undefined
    )
    const sso = createSso({ findConnection, resolveUser, baseUrl: BASE_URL })

    expect(await sso.findConnection('acme')).toEqual(oidcConnection(idp))
    expect(await sso.findConnection('off')).toBeUndefined()
    expect(await sso.findConnection('nope')).toBeUndefined()
    await expect(sso.findConnection('broken')).rejects.toThrow(
      'createSso(): connection "broken": clientSecret must be a non-empty string.'
    )
    await expect(sso.findConnection('moved')).rejects.toThrow(
      'createSso(): findConnection("moved") returned connection "elsewhere".'
    )
    findConnection.mockClear()
    expect(await sso.findConnection('a b')).toBeUndefined()
    expect(findConnection).not.toHaveBeenCalled()
  })

  it('needs the SAML protocol for a SAML connection', async () => {
    const idp = createFakeOidcProvider()
    const options = {
      connections: [oidcConnection(idp), samlConnection],
      resolveUser,
      baseUrl: BASE_URL,
    }

    const withoutSaml = createSso(options)
    await expect(withoutSaml.findConnection('globex')).rejects.toThrow(
      'createSso(): connection "globex" uses saml: add createSamlProtocol() of @dotpress/auth/saml to protocols.'
    )
    expect(() => withoutSaml.protocolOf(samlConnection)).toThrow(TypeError)

    const saml: SsoProtocol = {
      protocol: 'saml',
      start: vi.fn(),
      finish: vi.fn(),
    }
    expect(() => createSso({ ...options, protocols: [saml] })).toThrow(
      'createSso(): replayStore is required with createSamlProtocol()'
    )
    const withSaml = createSso({
      ...options,
      protocols: [saml],
      replayStore: createMemoryRateLimitStore(),
    })
    expect(await withSaml.findConnection('globex')).toEqual(samlConnection)
    expect(withSaml.protocolOf(samlConnection)).toBe(saml)
    expect(withSaml.protocolOf(oidcConnection(idp)).protocol).toBe('oidc')
  })
})

describe('createSso() options', () => {
  const idp = createFakeOidcProvider()
  const valid = {
    connections: [oidcConnection(idp)],
    resolveUser,
    baseUrl: BASE_URL,
  }
  const create = (options: Record<string, unknown>) => () =>
    createSso(options as unknown as SsoOptions)

  it('resolves the defaults', () => {
    const store = createMemoryRateLimitStore()
    expect(createSso(valid).options).toEqual({
      trustIdpMfa: false,
      replayStore: undefined,
      baseUrl: BASE_URL,
    })
    expect(
      createSso({
        ...valid,
        baseUrl: 'http://localhost:3000/auth/',
        trustIdpMfa: true,
        replayStore: store,
      }).options
    ).toEqual({
      trustIdpMfa: true,
      replayStore: store,
      baseUrl: 'http://localhost:3000/auth',
    })
  })

  it('stores trustIdpMfa without changing the profiles', async () => {
    const { idp: trusted, sso } = setup({ trustIdpMfa: true })
    expect(sso.options.trustIdpMfa).toBe(true)
    expect((await login(sso, trusted)).mfa).toBe(false)
  })

  it('needs connections or findConnection, not both', () => {
    const none = { resolveUser, baseUrl: BASE_URL }
    expect(create(none)).toThrow(
      'createSso(): give connections (a list) or findConnection (a function), not both.'
    )
    expect(create({ ...valid, findConnection: async () => undefined })).toThrow(
      'createSso(): give connections (a list) or findConnection (a function), not both.'
    )
    expect(create({ ...none, findConnection: 'acme' })).toThrow(
      'createSso(): findConnection must be a function.'
    )
    expect(create({ ...valid, connections: [] })).toThrow(
      'createSso(): connections must be a non-empty list.'
    )
  })

  it('rejects an invalid baseUrl', () => {
    for (const baseUrl of [
      undefined,
      'api.example.com/auth',
      'http://api.example.com/auth',
      'https://api.example.com/auth?x=1',
      'https://api.example.com/auth#x',
      'https://user:pass@api.example.com/auth',
    ]) {
      expect(create({ ...valid, baseUrl })).toThrow(
        'createSso(): baseUrl must be an https URL'
      )
    }
  })

  it('rejects duplicate and invalid connections', () => {
    expect(
      create({
        ...valid,
        connections: [oidcConnection(idp), oidcConnection(idp)],
      })
    ).toThrow('createSso(): connection "acme" is given twice.')
    const invalid: [Record<string, unknown>, string][] = [
      [{ id: 'a/b' }, 'connections[0]: id must be'],
      [
        { protocol: 'ldap' },
        'connection "acme": protocol must be "oidc" or "saml".',
      ],
      [
        { issuer: 'http://idp.example.com' },
        'connection "acme": issuer must be an https URL',
      ],
      [
        { clientId: '' },
        'connection "acme": clientId must be a non-empty string.',
      ],
      [
        { scopes: ['email'] },
        'connection "acme": scopes must be a list of scopes with "openid"',
      ],
      [{ enabled: 'yes' }, 'connection "acme": enabled must be a boolean.'],
      [{ tenant: 'acme' }, 'connection "acme": unknown field "tenant".'],
    ]
    for (const [overrides, message] of invalid) {
      expect(
        create({
          ...valid,
          connections: [{ ...oidcConnection(idp), ...overrides }],
        })
      ).toThrow(`createSso(): ${message}`)
    }
    expect(
      create({
        ...valid,
        connections: [{ ...samlConnection, idpCertificates: [] }],
      })
    ).toThrow(
      'createSso(): connection "globex": idpCertificates must be a non-empty list'
    )
    expect(
      create({
        ...valid,
        connections: [{ ...samlConnection, allowIdpInitiated: 'no' }],
      })
    ).toThrow(
      'createSso(): connection "globex": allowIdpInitiated must be a boolean.'
    )
    expect(
      create({
        ...valid,
        connections: [{ ...samlConnection, trustEmail: 'yes' }],
      })
    ).toThrow('createSso(): connection "globex": trustEmail must be a boolean.')
  })

  it('rejects unknown options and invalid values', () => {
    expect(create({ ...valid, redirectBaseUrl: BASE_URL })).toThrow(
      'createSso(): unknown option "redirectBaseUrl".'
    )
    expect(create({ ...valid, resolveUser: undefined })).toThrow(
      'createSso(): resolveUser must be a function.'
    )
    expect(create({ ...valid, discover: 'acme' })).toThrow(
      'createSso(): discover must be a function.'
    )
    expect(create({ ...valid, trustIdpMfa: 'yes' })).toThrow(
      'createSso(): trustIdpMfa must be a boolean.'
    )
    expect(create({ ...valid, replayStore: {} })).toThrow(
      'createSso(): replayStore must be a RateLimitStore'
    )
    expect(create({ ...valid, fetch: 'fetch' })).toThrow(
      'createSso(): fetch must be a function.'
    )
  })

  it('takes one protocol per name, besides the built-in OpenID Connect', () => {
    const saml = { protocol: 'saml', start: vi.fn(), finish: vi.fn() }
    expect(create({ ...valid, protocols: [saml, saml] })).toThrow(
      'createSso(): protocols: "saml" is given twice.'
    )
    expect(
      create({ ...valid, protocols: [{ ...saml, protocol: 'oidc' }] })
    ).toThrow('createSso(): protocols: OpenID Connect is built in')
    expect(create({ ...valid, protocols: [{ protocol: 'saml' }] })).toThrow(
      'createSso(): protocols must be SSO protocols'
    )
  })
})

describe('createSso() discover and resolveUser', () => {
  const idp = createFakeOidcProvider()
  const connections = [oidcConnection(idp)]

  it('has no discover without the option', () => {
    expect(
      createSso({ connections, resolveUser, baseUrl: BASE_URL }).discover
    ).toBeUndefined()
  })

  it('discovers with a normalized address', async () => {
    const discover = vi.fn(async (email: string) =>
      email.endsWith('@acme.com')
        ? { connectionId: 'acme', enforced: true }
        : undefined
    )
    const sso = createSso({
      connections,
      resolveUser,
      discover,
      baseUrl: BASE_URL,
    })

    expect(await sso.discover?.('  Ada@ACME.com ')).toEqual({
      connectionId: 'acme',
      enforced: true,
    })
    expect(discover).toHaveBeenCalledWith('ada@acme.com')
    expect(await sso.discover?.('ada@example.com')).toBeUndefined()
  })

  it('checks the routing of discover', async () => {
    const sso = createSso({
      connections,
      resolveUser,
      baseUrl: BASE_URL,
      discover: async () => ({ connectionId: 'acme' }) as never,
    })
    await expect(sso.discover?.('ada@acme.com')).rejects.toThrow(TypeError)
  })

  it('forwards resolveUser and checks its user', async () => {
    const input = {
      connection: connections[0] as SsoConnection,
      profile: {
        subject: 'u-42',
        email: 'ada@acme.com',
        emailVerified: true,
        name: undefined,
        attributes: {},
        mfa: false,
      },
      existingUserId: undefined,
      provider: 'sso:acme',
    }
    const forward = vi.fn(async () => ({ userId: 'u-1', created: true }))
    const sso = createSso({
      connections,
      resolveUser: forward,
      baseUrl: BASE_URL,
    })
    expect(await sso.resolveUser(input)).toEqual({
      userId: 'u-1',
      created: true,
    })
    expect(forward).toHaveBeenCalledWith(input)

    const empty = createSso({
      connections,
      baseUrl: BASE_URL,
      resolveUser: async () => ({ userId: '' }),
    })
    await expect(empty.resolveUser(input)).rejects.toThrow(
      'createSso(): resolveUser must return { userId }, with a non-empty string.'
    )

    const rejected = createSso({
      connections,
      baseUrl: BASE_URL,
      resolveUser: async () => {
        throw ssoRejected('MEMBER_INACTIVE')
      },
    })
    await expect(rejected.resolveUser(input)).rejects.toMatchObject({
      code: 'SSO_REJECTED',
      data: { reason: 'MEMBER_INACTIVE' },
    })
  })
})
