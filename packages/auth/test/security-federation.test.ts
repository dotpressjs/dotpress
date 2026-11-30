// Regressions of the security review (OAuth, SSO, SAML): each test asserts
// the safe behaviour of a reproduced finding.
import { createMemoryRateLimitStore } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  type AuthEvent,
  type AuthOptions,
  type SsoConnection,
} from '../src/index.js'
import { createOAuth, createOidcProvider } from '../src/oauth/index.js'
import { createSamlProtocol } from '../src/saml/index.js'
import { createSso } from '../src/sso/index.js'
import {
  createFakeOidcProvider,
  createMemoryDataProvider,
  createMessageOutbox,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { keys, plainHasher } from './support.js'
import { createFakeSamlIdp } from './support/fake-saml-idp.js'

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const APP = 'https://app.example.com/'
const VICTIM = 'victim@example.com'
const ATTACKER_PW = 'attacker-chosen-password'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

const mk = async (settings: Partial<AuthOptions>, users: MemoryUser[] = []) => {
  const dataProvider = createMemoryDataProvider({ users })
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    messages: { send: createMessageOutbox().send },
    links: { baseUrl: 'https://app.example.com' },
    redirects: { allowed: [APP] },
    secrets: { keys: [SECRET_KEY] },
    cookies: { enabled: true, secure: false },
    handoff: true,
    ...settings,
  })
  const app = await createTestApp({ plugins: [authPlugin(auth)] })
  return { auth, fetch: app.fetch as Fetch, dataProvider, events }
}

const call = async (
  fetch: Fetch,
  method: string,
  path: string,
  body?: unknown,
  accessToken?: string
) => {
  const res = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { res, body: text ? JSON.parse(text) : undefined }
}

const cookiePairs = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0]!)
    .filter((cookie) => !cookie.endsWith('='))

const errorOf = (res: Response) =>
  new URL(res.headers.get('location')!).searchParams.get('error')

const oauthOf = (
  idp: FakeOidcProvider,
  options: { linking?: 'explicit' | 'verified_email' } = {}
) =>
  createOAuth({
    redirectBaseUrl: 'http://localhost/auth',
    ...options,
    providers: [
      createOidcProvider({
        id: 'idp',
        issuer: idp.issuer,
        clientId: 'client',
        clientSecret: 'secret',
        fetch: idp.fetch,
      }),
    ],
  })

/** Starts an OAuth flow: the redirect and the state cookie. */
const oauthStart = (fetch: Fetch, query = '') =>
  fetch(`/auth/oauth/idp/start?redirectTo=${encodeURIComponent(APP)}${query}`, {
    redirect: 'manual',
  })

const oauthCallback = (
  fetch: Fetch,
  parameters: URLSearchParams | string,
  cookies: string[]
) =>
  fetch(`/auth/oauth/idp/callback?${parameters}`, {
    redirect: 'manual',
    headers: { cookie: cookies.join('; ') },
  })

const oauthLogin = async (
  fetch: Fetch,
  idp: FakeOidcProvider,
  consent: FakeOidcAuthorizeInput
) => {
  const started = await oauthStart(fetch)
  const parameters = idp.authorize(started.headers.get('location')!, consent)
  return oauthCallback(fetch, parameters, cookiePairs(started))
}

const ACME: SsoConnection = {
  id: 'acme',
  protocol: 'oidc',
  issuer: 'https://idp.acme.com',
  clientId: 'client',
  clientSecret: 'secret',
  enabled: true,
}

describe('H1c: OAuth linking by verified email claims an unverified account', () => {
  it('removes the password and the sessions of the pre-hijacker', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { auth, fetch, dataProvider, events } = await mk({
      signUp: true,
      oauth: oauthOf(idp, { linking: 'verified_email' }),
    })
    // The attacker signs up first with the victim's address.
    const signUp = await call(fetch, 'POST', '/auth/sign-up', {
      email: VICTIM,
      password: ATTACKER_PW,
    })
    expect(signUp.res.status).toBeLessThan(300)
    const account = await dataProvider.users.findByEmail(VICTIM)
    expect(account?.emailVerified).toBe(false)
    const attackerToken =
      signUp.body?.accessToken ??
      (await auth.generateTokensForUser({ userId: account!.userId }))
        .accessToken

    // The victim uses "Continue with <provider>".
    const callback = await oauthLogin(fetch, idp, {
      subject: 'provider-victim',
      email: VICTIM,
    })
    expect(errorOf(callback)).toBeNull()

    const identities = [...dataProvider.tables.identities.values()]
    expect(identities).toHaveLength(1)
    expect(identities[0]!.userId).toBe(account!.userId)
    const claimed = await dataProvider.users.findAccount(account!.userId)
    expect(claimed).toMatchObject({ emailVerified: true, hasPassword: false })
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'session.revoked_all',
        userId: account!.userId,
        reason: 'account_claimed',
      })
    )

    // The attacker keeps neither the session nor the password.
    const me = await call(fetch, 'GET', '/auth/me', undefined, attackerToken)
    expect(me.res.status).toBe(401)
    const login = await call(fetch, 'POST', '/auth/login', {
      username: VICTIM,
      password: ATTACKER_PW,
    })
    expect(login.res.status).toBe(401)
  })

  it('links a verified account without changing it', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const ada: MemoryUser = {
      id: 'u1',
      username: 'ada@example.com',
      email: 'ada@example.com',
      emailVerified: true,
      passwordHash: 'plain:correct horse',
    }
    const { fetch, events } = await mk(
      { oauth: oauthOf(idp, { linking: 'verified_email' }) },
      [ada]
    )
    const callback = await oauthLogin(fetch, idp, {
      subject: 'a-1',
      email: 'ada@example.com',
    })
    expect(errorOf(callback)).toBeNull()
    expect(events.map((event) => event.type)).not.toContain(
      'session.revoked_all'
    )
    const login = await call(fetch, 'POST', '/auth/login', {
      username: 'ada@example.com',
      password: 'correct horse',
    })
    expect(login.res.status).toBe(200)
  })

  it('requires users.setPasswordHash and users.markEmailVerified', () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const dataProvider = createMemoryDataProvider()
    const users = { ...dataProvider.users, setPasswordHash: undefined }
    expect(() =>
      createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: { ...dataProvider, users },
        redirects: { allowed: [APP] },
        secrets: { keys: [SECRET_KEY] },
        oauth: oauthOf(idp, { linking: 'verified_email' }),
      })
    ).toThrow('dataProvider.users.setPasswordHash()')
  })
})

describe('H1: an SSO login linked to an existing account claims it when unverified', () => {
  it('removes the password of the unverified account', async () => {
    const idp = createFakeOidcProvider({
      issuer: ACME.issuer,
      clientSecret: 'secret',
    })
    const unverified: MemoryUser = {
      id: 'u1',
      username: 'ada@acme.com',
      email: 'ada@acme.com',
      emailVerified: false,
      passwordHash: `plain:${ATTACKER_PW}`,
    }
    const app = await mk(
      {
        sso: createSso({
          baseUrl: 'http://localhost/auth',
          connections: [ACME],
          fetch: idp.fetch,
          // The app finds the account of the address.
          resolveUser: async () => ({ userId: 'u1' }),
        }),
      },
      [unverified]
    )
    const started = await app.fetch(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
      { redirect: 'manual' }
    )
    const parameters = idp.authorize(started.headers.get('location')!, {
      subject: 'idp-ada',
      email: 'ada@acme.com',
    })
    const callback = await app.fetch(
      `/auth/sso/acme/oidc/callback?${parameters}`,
      {
        redirect: 'manual',
        headers: { cookie: cookiePairs(started).join('; ') },
      }
    )
    expect(errorOf(callback)).toBeNull()
    expect(await app.dataProvider.users.findAccount('u1')).toMatchObject({
      emailVerified: true,
      hasPassword: false,
    })
    const login = await call(app.fetch, 'POST', '/auth/login', {
      username: 'ada@acme.com',
      password: ATTACKER_PW,
    })
    expect(login.res.status).toBe(401)
  })
})

describe('M3: the JWKS of a tenant IdP is fetched with limits', () => {
  it('does not fetch a plain-http link-local jwks_uri', async () => {
    const METADATA = 'http://169.254.169.254/latest/meta-data/jwks'
    const idp = createFakeOidcProvider({
      issuer: ACME.issuer,
      clientSecret: 'secret',
    })
    const fetched: string[] = []
    const inits: (RequestInit | undefined)[] = []
    const idpFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      fetched.push(url)
      inits.push(init)
      if (url.endsWith('/.well-known/openid-configuration')) {
        const document = await (await idp.fetch(input, init)).json()
        return Response.json({ ...document, jwks_uri: METADATA })
      }
      if (url === METADATA) return idp.fetch(`${ACME.issuer}/jwks`, init)
      return idp.fetch(input, init)
    }
    const { fetch } = await mk({
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        connections: [ACME],
        fetch: idpFetch,
        resolveUser: async () => ({ userId: 'u1' }),
      }),
    })
    const started = await fetch(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
      { redirect: 'manual' }
    )
    const parameters = idp.authorize(started.headers.get('location')!, {
      subject: 'idp-ada',
      email: 'ada@acme.com',
    })
    const callback = await fetch(`/auth/sso/acme/oidc/callback?${parameters}`, {
      redirect: 'manual',
      headers: { cookie: cookiePairs(started).join('; ') },
    })
    expect(fetched).not.toContain(METADATA)
    expect(errorOf(callback)).toBe('SSO_ASSERTION_INVALID')
    for (const init of inits) expect(init?.redirect).toBe('error')
  })
})

describe('OAuth sign-up for an SSO-enforced address', () => {
  it('answers SSO_REQUIRED before creating the account', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch, dataProvider } = await mk({
      signUp: true,
      oauth: oauthOf(idp),
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        connections: [ACME],
        discover: async (email) =>
          email.endsWith('@acme.com')
            ? { connectionId: 'acme', enforced: true }
            : undefined,
        resolveUser: async () => {
          throw new Error('unused')
        },
      }),
    })
    const callback = await oauthLogin(fetch, idp, {
      subject: 'provider-bob',
      email: 'bob@acme.com',
    })
    expect(errorOf(callback)).toBe('SSO_REQUIRED')
    expect(dataProvider.tables.users.size).toBe(0)
    expect(dataProvider.tables.identities.size).toBe(0)
  })
})

describe('PKCE challenge checked before the redirect', () => {
  it('refuses an OAuth start in body mode without a valid challenge', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch, dataProvider } = await mk({ oauth: oauthOf(idp) })
    for (const query of ['&mode=body', '&mode=body&codeChallenge=short']) {
      const started = await oauthStart(fetch, query)
      expect(started.status).toBe(400)
      expect(await started.json()).toMatchObject({
        error: 'CODE_CHALLENGE_REQUIRED',
      })
      expect(started.headers.get('location')).toBeNull()
    }
    expect(dataProvider.tables.users.size).toBe(0)
  })

  it('refuses an SSO start in body mode without a challenge', async () => {
    const { fetch } = await mk({
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        connections: [ACME],
        resolveUser: async () => ({ userId: 'u1' }),
      }),
    })
    const started = await fetch('/auth/sso/acme/start?mode=body', {
      redirect: 'manual',
    })
    expect(started.status).toBe(400)
    expect(await started.json()).toMatchObject({
      error: 'CODE_CHALLENGE_REQUIRED',
    })
  })

  it('refuses an IdP-initiated SAML response in body mode before reading it', async () => {
    const idp = createFakeSamlIdp()
    const replayStore = createMemoryRateLimitStore()
    const increment = vi.spyOn(replayStore, 'increment')
    const resolveUser = vi.fn(async () => ({ userId: 'u1' }))
    const { fetch } = await mk({
      cookies: { enabled: false },
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        protocols: [createSamlProtocol()],
        replayStore,
        connections: [
          {
            id: 'acme',
            protocol: 'saml',
            idpEntityId: idp.entityId,
            idpSsoUrl: idp.ssoUrl,
            idpCertificates: [idp.certificate],
            allowIdpInitiated: true,
            enabled: true,
          },
        ],
        resolveUser,
      }),
    })
    const response = idp.respond(undefined, {
      nameId: 'ada',
      audience: 'http://localhost/auth/sso/acme/saml/metadata',
      recipient: 'http://localhost/auth/sso/acme/saml/acs',
    })
    const acs = await fetch('/auth/sso/acme/saml/acs', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: response.toString(),
    })
    expect(errorOf(acs)).toBe('CODE_CHALLENGE_REQUIRED')
    expect(increment).not.toHaveBeenCalled()
    expect(resolveUser).not.toHaveBeenCalled()
  })
})

describe('OAuth and SSO callbacks', () => {
  it('accepts the state of a flow once', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch } = await mk({ oauth: oauthOf(idp) })
    const started = await oauthStart(fetch)
    const parameters = idp.authorize(started.headers.get('location')!, {
      subject: 'g-1',
      email: 'grace@example.com',
    })
    const first = await oauthCallback(fetch, parameters, cookiePairs(started))
    expect(errorOf(first)).toBeNull()
    const replay = await oauthCallback(fetch, parameters, cookiePairs(started))
    expect(errorOf(replay)).toBe('OAUTH_STATE_INVALID')
  })

  it('limits the OAuth callbacks per IP', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch } = await mk({
      oauth: oauthOf(idp),
      rateLimits: { oauth: { callbackIp: { max: 2, window: '15m' } } },
    })
    const started = await oauthStart(fetch)
    const junk = 'code=junk&state=junk'
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await oauthCallback(fetch, junk, cookiePairs(started))
      expect(res.status).toBe(302)
    }
    const limited = await oauthCallback(fetch, junk, cookiePairs(started))
    expect(limited.status).toBe(429)
  })

  it('limits the SSO callbacks per IP', async () => {
    const { fetch } = await mk({
      rateLimits: { sso: { callbackIp: { max: 1, window: '15m' } } },
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        connections: [ACME],
        resolveUser: async () => ({ userId: 'u1' }),
      }),
    })
    const path = '/auth/sso/acme/oidc/callback?code=junk&state=junk'
    expect((await fetch(path, { redirect: 'manual' })).status).toBe(302)
    expect((await fetch(path, { redirect: 'manual' })).status).toBe(429)
  })

  it('names the state cookies __Host- on path / with secure cookies', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const oidc = createFakeOidcProvider({
      issuer: ACME.issuer,
      clientSecret: 'secret',
    })
    const { fetch } = await mk({
      cookies: { enabled: true, secure: true, domain: 'example.com' },
      oauth: oauthOf(idp),
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        connections: [ACME],
        fetch: oidc.fetch,
        resolveUser: async () => ({ userId: 'u1' }),
      }),
    })
    const oauth = (await oauthStart(fetch)).headers.getSetCookie()[0]!
    const sso = (
      await fetch('/auth/sso/acme/start', { redirect: 'manual' })
    ).headers.getSetCookie()[0]!
    for (const [cookie, name] of [
      [oauth, '__Host-dotpress_oauth_state='],
      [sso, '__Host-dotpress_sso_state='],
    ] as const) {
      expect(cookie.startsWith(name)).toBe(true)
      expect(cookie).toMatch(/; Path=\/(;|$)/)
      expect(cookie).toMatch(/; Secure/)
      expect(cookie).not.toMatch(/Domain=/i)
    }
  })
})

describe('SAML replay store', () => {
  it('is required with the SAML protocol: no fallback to the rate-limit store', () => {
    const options = {
      baseUrl: 'http://localhost/auth',
      connections: [ACME],
      resolveUser: async () => ({ userId: 'u1' }),
      protocols: [createSamlProtocol()],
    }
    expect(() => createSso(options)).toThrow(
      'createSso(): replayStore is required with createSamlProtocol()'
    )
    const replayStore = createMemoryRateLimitStore()
    expect(createSso({ ...options, replayStore }).options.replayStore).toBe(
      replayStore
    )
  })
})
