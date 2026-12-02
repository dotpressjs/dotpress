// Regressions of the security review (OAuth, SSO, SAML): each test asserts
// the safe behaviour of a reproduced finding.
import { createMemoryRateLimitStore } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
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
import { internalsOf } from '../src/auth.js'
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

  it('sends the account_claimed notice to the owner of the address', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const outbox = createMessageOutbox()
    const { fetch } = await mk(
      {
        messages: { send: outbox.send },
        oauth: oauthOf(idp, { linking: 'verified_email' }),
      },
      [
        {
          id: 'u1',
          username: VICTIM,
          email: VICTIM,
          emailVerified: false,
          passwordHash: `plain:${ATTACKER_PW}`,
        },
      ]
    )
    const callback = await oauthLogin(fetch, idp, {
      subject: 'provider-victim',
      email: VICTIM,
    })
    expect(errorOf(callback)).toBeNull()
    expect(outbox.last('account_claimed', VICTIM)).toMatchObject({
      userId: 'u1',
      passwordRemoved: true,
    })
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
    const outbox = createMessageOutbox()
    const app = await mk(
      {
        messages: { send: outbox.send },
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
    expect(outbox.last('account_claimed', 'ada@acme.com')).toMatchObject({
      userId: 'u1',
      passwordRemoved: true,
    })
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

  it('limits the OAuth callbacks per IP, replays of a used state included', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch } = await mk({
      oauth: oauthOf(idp),
      rateLimits: { oauth: { callbackIp: { max: 2, window: '15m' } } },
    })
    const started = await oauthStart(fetch)
    const junk = 'code=junk&state=junk'
    // The first callback uses the state: not counted.
    const first = await oauthCallback(fetch, junk, cookiePairs(started))
    expect(errorOf(first)).not.toBe('OAUTH_STATE_INVALID')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await oauthCallback(fetch, junk, cookiePairs(started))
      expect(errorOf(res)).toBe('OAUTH_STATE_INVALID')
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

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}
const GRACE: MemoryUser = {
  id: 'u2',
  username: 'grace@example.com',
  email: 'grace@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

const passwordLogin = async (fetch: Fetch, username = ADA.username) => {
  const { body } = await call(fetch, 'POST', '/auth/login', {
    username,
    password: 'correct horse',
  })
  return body.accessToken as string
}

/** Starts a link from a session: the URL of the provider, the state cookie. */
const startLink = async (fetch: Fetch, accessToken: string) => {
  const res = await fetch('/auth/oauth/idp/link', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ redirectTo: APP }),
  })
  const { url } = (await res.json()) as { url: string }
  return { url, cookies: cookiePairs(res) }
}

const ATTACKER_AT_IDP = {
  subject: 'attacker-provider-account',
  email: 'attacker@evil.example',
}

describe('R4: an OAuth link ends only while its session is active', () => {
  it('refuses a link started before a password reset', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const outbox = createMessageOutbox()
    const { fetch, dataProvider } = await mk(
      {
        passwordReset: true,
        messages: { send: outbox.send },
        oauth: oauthOf(idp),
      },
      [ADA]
    )
    const attacker = await passwordLogin(fetch)
    const link = await startLink(fetch, attacker)
    // The victim takes the account back: every session is revoked.
    await call(fetch, 'POST', '/auth/password/forgot', { email: ADA.email })
    const reset = outbox.last('password_reset', ADA.email!)!
    const done = await call(fetch, 'POST', '/auth/password/reset', {
      token: reset.token,
      password: 'a brand new password',
    })
    expect(done.res.status).toBe(200)

    vi.setSystemTime(new Date(Date.now() + 120_000))
    const callback = await oauthCallback(
      fetch,
      idp.authorize(link.url, ATTACKER_AT_IDP),
      link.cookies
    )
    expect(errorOf(callback)).toBe('SESSION_REVOKED')
    expect(dataProvider.tables.identities.size).toBe(0)
  })

  it('refuses a link whose session belongs to another user', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { auth, fetch, dataProvider } = await mk({ oauth: oauthOf(idp) }, [
      ADA,
      GRACE,
    ])
    const grace = await passwordLogin(fetch, GRACE.username)
    const started = await internalsOf(auth)!.oauth!.start({
      provider: 'idp',
      mode: 'cookie',
      redirectTo: APP,
      linkUserId: ADA.id,
      linkSessionId: decodeJwt(grace).sid as string,
    })
    const callback = await oauthCallback(
      fetch,
      idp.authorize(started.url.href, ATTACKER_AT_IDP),
      [`dotpress_oauth_state=${started.state}`]
    )
    expect(errorOf(callback)).toBe('SESSION_REVOKED')
    expect(dataProvider.tables.identities.size).toBe(0)
  })

  it('links while the session is active', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { fetch, dataProvider } = await mk({ oauth: oauthOf(idp) }, [ADA])
    const link = await startLink(fetch, await passwordLogin(fetch))
    const callback = await oauthCallback(
      fetch,
      idp.authorize(link.url, { subject: 'a-1', email: ADA.email }),
      link.cookies
    )
    expect(errorOf(callback)).toBeNull()
    expect(
      new URL(callback.headers.get('location')!).searchParams.get('linked')
    ).toBe('idp')
    expect([...dataProvider.tables.identities.values()]).toEqual([
      expect.objectContaining({ userId: ADA.id, provider: 'idp' }),
    ])
  })

  it('asks linkSessionId with linkUserId', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const { auth } = await mk({ oauth: oauthOf(idp) }, [ADA])
    await expect(
      internalsOf(auth)!.oauth!.start({
        provider: 'idp',
        mode: 'cookie',
        linkUserId: 'u1',
      })
    ).rejects.toThrow(
      'auth.oauth.start(): give linkUserId and linkSessionId together'
    )
  })
})

describe('R6: the callback limits count the callbacks without a valid state only', () => {
  it('never blocks a valid OAuth flow behind a shared address', async () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    // Without client address, every client shares the `unknown` counter.
    const { fetch } = await mk({
      oauth: oauthOf(idp),
      rateLimits: { oauth: { callbackIp: { max: 1, window: '15m' } } },
    })
    const junk = 'code=junk&state=junk'
    expect(errorOf(await oauthCallback(fetch, junk, []))).toBe(
      'OAUTH_STATE_INVALID'
    )
    expect((await oauthCallback(fetch, junk, [])).status).toBe(429)

    for (const subject of ['g-1', 'g-2']) {
      const callback = await oauthLogin(fetch, idp, {
        subject,
        email: `${subject}@example.com`,
      })
      expect(callback.status).toBe(302)
      expect(errorOf(callback)).toBeNull()
    }
  })

  it('never blocks a valid SSO flow behind a shared address', async () => {
    const idp = createFakeOidcProvider({
      issuer: ACME.issuer,
      clientSecret: 'secret',
    })
    const { fetch } = await mk(
      {
        rateLimits: { sso: { callbackIp: { max: 1, window: '15m' } } },
        sso: createSso({
          baseUrl: 'http://localhost/auth',
          connections: [ACME],
          fetch: idp.fetch,
          resolveUser: async () => ({ userId: ADA.id }),
        }),
      },
      [ADA]
    )
    const junk = '/auth/sso/acme/oidc/callback?code=junk&state=junk'
    expect((await fetch(junk, { redirect: 'manual' })).status).toBe(302)
    expect((await fetch(junk, { redirect: 'manual' })).status).toBe(429)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const started = await fetch(
        `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
        { redirect: 'manual' }
      )
      const parameters = idp.authorize(started.headers.get('location')!, {
        subject: 'idp-ada',
        email: ADA.email,
      })
      const callback = await fetch(
        `/auth/sso/acme/oidc/callback?${parameters}`,
        {
          redirect: 'manual',
          headers: { cookie: cookiePairs(started).join('; ') },
        }
      )
      // 303: the auth cookies are set.
      expect(callback.status).toBe(303)
      expect(callback.headers.get('location')).toBe(APP)
    }
  })

  it('counts the SAML responses without flow before reading them', async () => {
    const idp = createFakeSamlIdp()
    const { fetch } = await mk(
      {
        rateLimits: { sso: { callbackIp: { max: 1, window: '15m' } } },
        sso: createSso({
          baseUrl: 'http://localhost/auth',
          protocols: [createSamlProtocol()],
          replayStore: createMemoryRateLimitStore(),
          connections: [
            {
              id: 'acme',
              protocol: 'saml',
              idpEntityId: idp.entityId,
              idpSsoUrl: idp.ssoUrl,
              idpCertificates: [idp.certificate],
              enabled: true,
            },
          ],
          resolveUser: async () => ({ userId: ADA.id }),
        }),
      },
      [ADA]
    )
    const acs = (parameters: URLSearchParams, cookies: string[]) =>
      fetch('/auth/sso/acme/saml/acs', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: cookies.join('; '),
        },
        body: parameters.toString(),
      })
    const junk = new URLSearchParams({ SAMLResponse: 'junk' })
    expect(errorOf(await acs(junk, []))).toBe('SSO_ASSERTION_INVALID')
    expect((await acs(junk, [])).status).toBe(429)

    const started = await fetch(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
      { redirect: 'manual' }
    )
    const response = idp.respond(started.headers.get('location')!, {
      nameId: 'ada',
      email: ADA.email,
    })
    const valid = await acs(response, cookiePairs(started))
    expect(valid.status).toBe(303)
    expect(valid.headers.get('location')).toBe(APP)
  })
})

describe('single use of the states', () => {
  it('requires rateLimits with oauth and sso', () => {
    const idp = createFakeOidcProvider({ clientSecret: 'secret' })
    const base = {
      keys,
      issuer: 'https://api.example.com',
      dataProvider: createMemoryDataProvider(),
      redirects: { allowed: [APP] },
      secrets: { keys: [SECRET_KEY] },
      rateLimits: false,
    } satisfies AuthOptions
    expect(() => createAuth({ ...base, oauth: oauthOf(idp) })).toThrow(
      'createAuth(): oauth requires rateLimits (single use of the state)'
    )
    const sso = createSso({
      baseUrl: 'http://localhost/auth',
      connections: [ACME],
      resolveUser: async () => ({ userId: 'u1' }),
    })
    expect(() => createAuth({ ...base, sso })).toThrow(
      'createAuth(): sso requires rateLimits (single use of the state)'
    )
  })
})

describe('OIDC SSO connections with trustEmail', () => {
  const profileOf = async (
    connection: Partial<SsoConnection>,
    claims: Record<string, unknown>
  ) => {
    const idp = createFakeOidcProvider({
      issuer: ACME.issuer,
      clientSecret: 'secret',
    })
    const verified: boolean[] = []
    const { fetch } = await mk(
      {
        sso: createSso({
          baseUrl: 'http://localhost/auth',
          connections: [{ ...ACME, ...connection } as SsoConnection],
          fetch: idp.fetch,
          resolveUser: async ({ profile }) => {
            verified.push(profile.emailVerified)
            return { userId: ADA.id }
          },
        }),
      },
      [ADA]
    )
    const started = await fetch(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
      { redirect: 'manual' }
    )
    const parameters = idp.authorize(started.headers.get('location')!, {
      subject: 'idp-ada',
      email: ADA.email,
      claims,
    })
    await fetch(`/auth/sso/acme/oidc/callback?${parameters}`, {
      redirect: 'manual',
      headers: { cookie: cookiePairs(started).join('; ') },
    })
    return verified[0]
  }

  it('trusts an address without email_verified claim', async () => {
    const absent = { email_verified: undefined }
    expect(await profileOf({}, absent)).toBe(false)
    expect(await profileOf({ trustEmail: true }, absent)).toBe(true)
  })

  it('keeps an address the IdP reports unverified', async () => {
    expect(
      await profileOf({ trustEmail: true }, { email_verified: false })
    ).toBe(false)
  })

  it('checks the field', () => {
    expect(() =>
      createSso({
        baseUrl: 'http://localhost/auth',
        connections: [
          { ...ACME, trustEmail: 'yes' } as unknown as SsoConnection,
        ],
        resolveUser: async () => ({ userId: 'u1' }),
      })
    ).toThrow('createSso(): connection "acme": trustEmail must be a boolean.')
  })
})
