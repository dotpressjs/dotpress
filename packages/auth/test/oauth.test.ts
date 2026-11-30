import { createHash } from 'node:crypto'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  type AuthEvent,
  type AuthOptions,
} from '../src/index.js'
import {
  createOAuth,
  createOidcProvider,
  type OAuthOptions,
} from '../src/oauth/index.js'
import {
  createFakeOidcProvider,
  createMemoryDataProvider,
  createMessageOutbox,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { keys, plainHasher } from './support.js'

const APP = 'https://app.example.com/after-login'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

const setup = async (
  settings: Partial<AuthOptions> = {},
  oauth: Partial<OAuthOptions> = {},
  users: MemoryUser[] = [ADA]
) => {
  const idp = createFakeOidcProvider({ clientSecret: 'secret' })
  const dataProvider = createMemoryDataProvider({ users })
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    secrets: { keys: [SECRET_KEY] },
    redirects: { allowed: ['https://app.example.com'] },
    cookies: { enabled: true, secure: false },
    handoff: true,
    oauth: createOAuth({
      redirectBaseUrl: 'http://localhost/auth',
      providers: [
        createOidcProvider({
          id: 'idp',
          issuer: idp.issuer,
          clientId: 'client',
          clientSecret: 'secret',
          fetch: idp.fetch,
        }),
      ],
      ...oauth,
    }),
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  return { auth, fetch: fetch as Fetch, dataProvider, events, idp }
}

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0]!)
    .filter((cookie) => !cookie.endsWith('='))

/** Starts a flow, consents at the provider, and calls the callback. */
const flow = async (
  { fetch, idp }: { fetch: Fetch; idp: FakeOidcProvider },
  consent: FakeOidcAuthorizeInput,
  start: { query?: string; url?: string; cookies?: string[] } = {}
) => {
  let authorizationUrl = start.url
  let cookies = start.cookies ?? []
  if (!authorizationUrl) {
    const started = await fetch(
      `/auth/oauth/idp/start?redirectTo=${encodeURIComponent(APP)}${start.query ?? ''}`,
      { redirect: 'manual' }
    )
    expect(started.status).toBe(302)
    authorizationUrl = started.headers.get('location')!
    cookies = cookiesOf(started)
  }
  const parameters = idp.authorize(authorizationUrl, consent)
  const res = await fetch(`/auth/oauth/idp/callback?${parameters}`, {
    redirect: 'manual',
    headers: { cookie: cookies.join('; ') },
  })
  expect(res.status).toBe(302)
  return { res, location: new URL(res.headers.get('location')!) }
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
  return { res, body: await res.json() }
}

const passwordLogin = async (fetch: Fetch) =>
  (
    await call(fetch, 'POST', '/auth/login', {
      username: 'ada@example.com',
      password: 'correct horse',
    })
  ).body.accessToken as string

const GRACE = { subject: 'g-1', email: 'Grace@Example.com', name: 'Grace' }

describe('OAuth login', () => {
  it('signs up a new user, links the identity, and sets the cookies', async () => {
    const app = await setup()
    const { res, location } = await flow(app, GRACE)
    expect(location.href).toBe(APP)
    const refreshCookie = cookiesOf(res).find((cookie) =>
      cookie.startsWith('dotpress_refresh_token=')
    )
    expect(refreshCookie).toBeDefined()

    const signedUp = app.events.find((event) => event.type === 'user.signed_up')
    expect(signedUp).toMatchObject({ method: 'oauth', provider: 'idp' })
    const userId = (signedUp as { userId: string }).userId
    expect(await app.dataProvider.identities.listByUser(userId)).toEqual([
      expect.objectContaining({
        provider: 'idp',
        subject: 'g-1',
        email: 'grace@example.com',
      }),
    ])
    expect(app.events.at(-1)).toMatchObject({ type: 'login.succeeded' })

    // The next login finds the identity.
    await flow(app, GRACE)
    expect(
      app.events.filter((event) => event.type === 'user.signed_up')
    ).toHaveLength(1)
  })

  it('hands a code to the client in body mode, bound to its PKCE challenge', async () => {
    const app = await setup()
    const codeVerifier = 'v'.repeat(43)
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url')
    const { location } = await flow(app, GRACE, {
      query: `&mode=body&codeChallenge=${codeChallenge}`,
    })
    const code = location.searchParams.get('code')
    expect(code).toBeTruthy()
    const exchanged = await call(app.fetch, 'POST', '/auth/token', {
      code,
      codeVerifier,
    })
    expect(exchanged.res.status).toBe(200)
    expect(decodeJwt(exchanged.body.accessToken).amr).toEqual(['fed'])
  })

  it('asks the link of an existing account, or links it by verified email', async () => {
    const explicit = await setup()
    const refused = await flow(explicit, {
      subject: 'a-1',
      email: 'ada@example.com',
    })
    expect(refused.location.searchParams.get('error')).toBe(
      'ACCOUNT_LINK_REQUIRED'
    )

    const byEmail = await setup({}, { linking: 'verified_email' })
    await flow(byEmail, { subject: 'a-1', email: 'ada@example.com' })
    expect(byEmail.events).toContainEqual(
      expect.objectContaining({ type: 'identity.linked', userId: 'u1' })
    )
    expect(byEmail.events.at(-1)).toMatchObject({
      type: 'login.succeeded',
      userId: 'u1',
    })
  })

  it('refuses an unverified address, and sign-ups when off', async () => {
    const app = await setup()
    const unverified = await flow(app, { ...GRACE, emailVerified: false })
    expect(unverified.location.searchParams.get('error')).toBe(
      'OAUTH_EMAIL_NOT_VERIFIED'
    )

    const closed = await setup({}, { signUp: false })
    const refused = await flow(closed, GRACE)
    expect(refused.location.searchParams.get('error')).toBe('SIGN_UP_DISABLED')
  })

  it('refuses a callback without the state cookie, or refused by the user', async () => {
    const app = await setup()
    const started = await app.fetch('/auth/oauth/idp/start', {
      redirect: 'manual',
    })
    const noCookie = await flow(app, GRACE, {
      url: started.headers.get('location')!,
    })
    expect(noCookie.location.origin).toBe('https://app.example.com')
    expect(noCookie.location.searchParams.get('error')).toBe(
      'OAUTH_STATE_INVALID'
    )

    const denied = await flow(app, { ...GRACE, error: 'access_denied' })
    expect(denied.location.searchParams.get('error')).toBe('OAUTH_FAILED')
  })

  it('drops a redirectTo outside redirects.allowed', async () => {
    const app = await setup()
    const started = await app.fetch(
      `/auth/oauth/idp/start?redirectTo=${encodeURIComponent('https://evil.example.org/')}`,
      { redirect: 'manual' }
    )
    const { location } = await flow(app, GRACE, {
      url: started.headers.get('location')!,
      cookies: cookiesOf(started),
    })
    expect(location.origin).toBe('https://app.example.com')
  })

  it('asks a second factor through the challenge parameter', async () => {
    const outbox = createMessageOutbox()
    const app = await setup({
      messages: { send: outbox.send },
      mfa: { email: true, required: 'always' },
    })
    const { location } = await flow(app, GRACE)
    expect(location.searchParams.get('challenge')).toBeTruthy()
  })
})

describe('linked identities', () => {
  it('links a provider account from a session, lists and unlinks it', async () => {
    const app = await setup()
    const accessToken = await passwordLogin(app.fetch)
    const linkRes = await app.fetch('/auth/oauth/idp/link', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ redirectTo: APP }),
    })
    expect(linkRes.status).toBe(200)
    const { url } = (await linkRes.json()) as { url: string }
    const { location } = await flow(
      app,
      { subject: 'a-1', email: 'ada@example.com' },
      { url, cookies: cookiesOf(linkRes) }
    )
    expect(location.searchParams.get('linked')).toBe('idp')

    const listed = await call(
      app.fetch,
      'GET',
      '/auth/identities',
      undefined,
      accessToken
    )
    expect(listed.body.identities).toEqual([
      expect.objectContaining({ provider: 'idp', email: 'ada@example.com' }),
    ])

    // The provider account now logs in Ada.
    await flow(app, { subject: 'a-1', email: 'ada@example.com' })
    expect(app.events.at(-1)).toMatchObject({
      type: 'login.succeeded',
      userId: 'u1',
    })

    const removed = await call(
      app.fetch,
      'DELETE',
      `/auth/identities/${listed.body.identities[0].id}`,
      undefined,
      accessToken
    )
    expect(removed.body).toEqual({ status: 'removed' })
    expect(app.events.at(-1)).toMatchObject({ type: 'identity.unlinked' })
  })

  it('refuses a provider account linked to another user', async () => {
    const app = await setup()
    await flow(app, GRACE)
    const accessToken = await passwordLogin(app.fetch)
    const linkRes = await app.fetch('/auth/oauth/idp/link', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    })
    const { url } = (await linkRes.json()) as { url: string }
    const { location } = await flow(app, GRACE, {
      url,
      cookies: cookiesOf(linkRes),
    })
    expect(location.searchParams.get('error')).toBe('IDENTITY_ALREADY_LINKED')
  })

  it('keeps the last way to log in of an account without password', async () => {
    const app = await setup()
    await flow(app, GRACE)
    const userId = (
      app.events.find((event) => event.type === 'user.signed_up') as {
        userId: string
      }
    ).userId
    const { accessToken } = await app.auth.generateTokensForUser({ userId })
    const [identity] = await app.dataProvider.identities.listByUser(userId)
    const removed = await call(
      app.fetch,
      'DELETE',
      `/auth/identities/${identity!.id}`,
      undefined,
      accessToken
    )
    expect(removed.res.status).toBe(409)
    expect(removed.body.error).toBe('LAST_LOGIN_METHOD')
  })
})

describe('createAuth() with oauth', () => {
  it('requires secrets and redirects', () => {
    const oauth = createOAuth({
      redirectBaseUrl: 'http://localhost/auth',
      providers: [
        createOidcProvider({
          id: 'idp',
          issuer: 'https://idp.example.com',
          clientId: 'client',
        }),
      ],
    })
    const base = {
      keys,
      issuer: 'https://api.example.com',
      dataProvider: createMemoryDataProvider(),
    }
    expect(() =>
      createAuth({ ...base, oauth, redirects: { allowed: [APP] } })
    ).toThrow('createAuth(): oauth requires secrets.keys')
    expect(() =>
      createAuth({ ...base, oauth, secrets: { keys: [SECRET_KEY] } })
    ).toThrow('createAuth(): oauth requires redirects.allowed')
    expect(() => createAuth({ ...base, oauth: {} as never })).toThrow(
      'createAuth(): oauth must be created by createOAuth()'
    )
  })
})

describe('provider tokens', () => {
  it('opens the tokens of an identity, and only on its own row', async () => {
    const app = await setup({}, { storeTokens: true })
    await flow(app, GRACE)
    await flow(app, { subject: 'h-1', email: 'hopper@example.com' })
    const [grace, hopper] = await Promise.all(
      ['g-1', 'h-1'].map((subject) =>
        app.dataProvider.identities.find({ provider: 'idp', subject })
      )
    )

    expect(
      await app.auth.oauth!.identities.tokens({
        userId: grace!.userId,
        identityId: grace!.id,
      })
    ).toMatchObject({ accessToken: expect.any(String) })

    // Sealed tokens copied to the row of another identity do not open.
    await app.dataProvider.identities.update(hopper!.id, {
      lastUsedAt: new Date(),
      email: 'hopper@example.com',
      tokens: grace!.tokens,
    })
    expect(
      await app.auth.oauth!.identities.tokens({
        userId: hopper!.userId,
        identityId: hopper!.id,
      })
    ).toBeUndefined()
    await expect(
      app.auth.oauth!.identities.tokens({
        userId: hopper!.userId,
        identityId: grace!.id,
      })
    ).rejects.toMatchObject({ code: 'IDENTITY_NOT_FOUND' })
  })
})
