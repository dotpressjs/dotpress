// Regression tests of the security review of the accounts, sessions and
// rate limits: each one fails on the vulnerable code.
import { createMemoryRateLimitStore } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import jwt from 'jsonwebtoken'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAnswerTiming } from '../src/accounts/shared.js'
import { countAttempt, countersOf } from '../src/core/rate-limits.js'
import {
  authPlugin,
  createAuth,
  type AuthOptions,
  type PasswordHasher,
  type SsoConnection,
  type UserStore,
} from '../src/index.js'
import { createPasskeys } from '../src/passkeys/index.js'
import { createSso } from '../src/sso/index.js'
import {
  createFakeOidcProvider,
  createMemoryDataProvider,
  createMessageOutbox,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type MemoryDataProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { keys, newRefreshToken, plainHasher } from './support.js'

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const VICTIM = 'victim@example.com'
const ATTACKER_PW = 'attacker-chosen-password'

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
  passwordHash: 'plain:battery staple',
}

afterEach(() => {
  vi.useRealTimers()
})

const mk = async (
  settings: Partial<AuthOptions> = {},
  users: MemoryUser[] = [],
  ip?: string
) => {
  const dataProvider: MemoryDataProvider = createMemoryDataProvider({ users })
  const outbox = createMessageOutbox()
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    messages: { send: outbox.send },
    links: { baseUrl: 'https://app.example.com' },
    redirects: { allowed: ['https://app.example.com'] },
    secrets: { keys: [SECRET_KEY] },
    ...settings,
  })
  const app = await createTestApp({
    plugins: [authPlugin(auth)],
    ...(ip !== undefined && { adapter: { ip } }),
  })
  return {
    auth,
    fetch: app.fetch as Fetch,
    logger: app.logger,
    dataProvider,
    outbox,
  }
}

interface Answer {
  res: Response
  // The bodies of the routes, read loosely.
  body: Record<string, string | undefined>
}

const call = async (
  fetch: Fetch,
  method: string,
  path: string,
  body?: unknown,
  accessToken?: string
): Promise<Answer> => {
  const res = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { res, body: text === '' ? {} : JSON.parse(text) }
}
const post = (fetch: Fetch, path: string, body: unknown, token?: string) =>
  call(fetch, 'POST', path, body, token)
const login = (fetch: Fetch, username: string, password: string) =>
  post(fetch, '/auth/login', { username, password })
const me = (fetch: Fetch, accessToken: string | undefined) =>
  call(fetch, 'GET', '/auth/me', undefined, accessToken)

const cookiePairs = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0]!)
    .filter((cookie) => !cookie.endsWith('='))

describe('H1 pre-hijacking: an unverified account is claimed, not adopted', () => {
  it('a magic link removes the password set by whoever signed up (required verification)', async () => {
    const { fetch, outbox, dataProvider } = await mk({
      signUp: true,
      emailVerification: { required: true },
      magicLink: true,
    })
    const signUp = await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: ATTACKER_PW,
    })
    expect(signUp.body.status).toBe('verification_sent')

    await post(fetch, '/auth/magic-link', { email: VICTIM })
    const { token } = outbox.last('magic_link', VICTIM)!
    const verified = await post(fetch, '/auth/magic-link/verify', { token })
    expect(verified.body.status).toBe('authenticated')

    const after = await login(fetch, VICTIM, ATTACKER_PW)
    expect(after.res.status).toBe(401)
    expect(after.body.error).toBe('INVALID_LOGIN')
    const user = dataProvider.tables.users.get(verified.body.userId!)!
    expect(user).toMatchObject({ passwordHash: null, emailVerified: true })
  })

  it('a magic link ends the sessions opened before it (defaults)', async () => {
    const { fetch, outbox } = await mk({ signUp: true, magicLink: true })
    const attacker = (
      await post(fetch, '/auth/sign-up', {
        email: VICTIM,
        password: ATTACKER_PW,
      })
    ).body
    expect(attacker.status).toBe('authenticated')

    await post(fetch, '/auth/magic-link', { email: VICTIM })
    const { token } = outbox.last('magic_link', VICTIM)!
    const verified = await post(fetch, '/auth/magic-link/verify', { token })
    expect(verified.body.userId).toBe(attacker.userId)

    expect((await me(fetch, attacker.accessToken)).res.status).toBe(401)
    const refreshed = await post(fetch, '/auth/refresh', {
      accessToken: attacker.accessToken,
      refreshToken: attacker.refreshToken,
    })
    expect(refreshed.res.status).toBe(401)
    expect((await login(fetch, VICTIM, ATTACKER_PW)).res.status).toBe(401)
    // The session of the owner of the address works.
    expect((await me(fetch, verified.body.accessToken)).res.status).toBe(200)
  })

  it('a sign-up with a verification starts no session by default', async () => {
    const { fetch } = await mk({ signUp: true, emailVerification: true })
    const signUp = await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: ATTACKER_PW,
    })
    expect(signUp.res.status).toBe(202)
    expect(signUp.body).toEqual({ status: 'verification_sent' })
  })

  it('the verification link ends the sessions opened before it, and what they started', async () => {
    const { fetch, outbox } = await mk({
      signUp: { autoLogin: true },
      emailVerification: true,
      emailChange: true,
    })
    const attacker = (
      await post(fetch, '/auth/sign-up', {
        email: VICTIM,
        password: ATTACKER_PW,
      })
    ).body
    expect(attacker.status).toBe('authenticated')
    const change = await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example' },
      attacker.accessToken
    )
    expect(change.res.status).toBe(202)
    const pending = outbox.last('email_change', 'attacker@evil.example')!

    const { token } = outbox.last('email_verification', VICTIM)!
    const verified = await post(fetch, '/auth/email/verify', { token })
    expect(verified.body.status).toBe('verified')

    expect((await me(fetch, attacker.accessToken)).res.status).toBe(401)
    const refreshed = await post(fetch, '/auth/refresh', {
      accessToken: attacker.accessToken,
      refreshToken: attacker.refreshToken,
    })
    expect(refreshed.res.status).toBe(401)
    const confirmed = await post(fetch, '/auth/email/change/confirm', {
      token: pending.token,
    })
    expect(confirmed.res.status).toBe(400)
    expect(confirmed.body.error).toBe('INVALID_TOKEN')
  })

  it('magicLink needs users.setPasswordHash() to claim the accounts', async () => {
    const dataProvider = createMemoryDataProvider()
    const users: UserStore = { ...dataProvider.users }
    delete users.setPasswordHash
    expect(() =>
      createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: { ...dataProvider, users } as MemoryDataProvider,
        messages: { send: async () => {} },
        links: { baseUrl: 'https://app.example.com' },
        magicLink: true,
      })
    ).toThrow('dataProvider.users.setPasswordHash()')
  })
})

const ssoSetup = async (enforced: { value: boolean } = { value: true }) => {
  const idp = createFakeOidcProvider({
    issuer: 'https://idp.acme.com',
    clientSecret: 'secret',
  })
  const connection: SsoConnection = {
    id: 'acme',
    protocol: 'oidc',
    issuer: idp.issuer,
    clientId: 'client',
    clientSecret: 'secret',
    enabled: true,
  }
  // A JIT member without password, and a member with one.
  const members: MemoryUser[] = [
    {
      id: 'u1',
      username: 'ada@acme.com',
      email: 'ada@acme.com',
      emailVerified: true,
      passwordHash: null,
    },
    {
      id: 'u2',
      username: 'bob@acme.com',
      email: 'bob@acme.com',
      emailVerified: true,
      passwordHash: 'plain:correct horse',
    },
  ]
  const dataProvider = createMemoryDataProvider({ users: members })
  const outbox = createMessageOutbox()
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    messages: { send: outbox.send },
    links: { baseUrl: 'https://app.example.com' },
    redirects: { allowed: ['https://app.example.com'] },
    secrets: { keys: [SECRET_KEY] },
    cookies: { enabled: true, secure: false, accessTokenInCookie: true },
    handoff: true,
    magicLink: true,
    emailChange: true,
    sso: createSso({
      baseUrl: 'http://localhost/auth',
      connections: [connection],
      fetch: idp.fetch,
      discover: async (email) =>
        enforced.value && email.endsWith('@acme.com')
          ? { connectionId: 'acme', enforced: true }
          : undefined,
      resolveUser: async (input) => {
        if (input.existingUserId) return { userId: input.existingUserId }
        const account = await dataProvider.users.findByEmail(
          input.profile.email!
        )
        return { userId: account!.userId }
      },
    }),
  })
  const app = await createTestApp({ plugins: [authPlugin(auth)] })
  return { fetch: app.fetch as Fetch, idp, outbox }
}

const ssoLogin = async (
  { fetch, idp }: { fetch: Fetch; idp: FakeOidcProvider },
  consent: FakeOidcAuthorizeInput
) => {
  const started = await fetch(
    `/auth/sso/acme/start?redirectTo=${encodeURIComponent('https://app.example.com/')}`,
    { redirect: 'manual' }
  )
  const parameters = idp.authorize(started.headers.get('location')!, consent)
  return fetch(`/auth/sso/acme/oidc/callback?${parameters}`, {
    redirect: 'manual',
    headers: { cookie: cookiePairs(started).join('; ') },
  })
}

describe('H2 an account of an enforced SSO domain keeps its address', () => {
  it('refuses the email change of an SSO member', async () => {
    const s = await ssoSetup()
    const callback = await ssoLogin(s, {
      subject: 'idp-ada',
      email: 'ada@acme.com',
    })
    const accessToken = cookiePairs(callback)
      .find((cookie) => cookie.startsWith('dotpress_access_token='))!
      .slice('dotpress_access_token='.length)
    expect(decodeJwt(accessToken).amr).toContain('fed')

    const change = await post(
      s.fetch,
      '/auth/email/change',
      { newEmail: 'ada.personal@gmail.com' },
      accessToken
    )
    expect(change.res.status).toBe(403)
    expect(change.body.error).toBe('SSO_REQUIRED')
    expect(s.outbox.last('email_change')).toBeUndefined()
  })

  it('refuses the confirmation of a link sent before the enforcement', async () => {
    const enforced = { value: false }
    const s = await ssoSetup(enforced)
    const session = (await login(s.fetch, 'bob@acme.com', 'correct horse')).body
    const change = await post(
      s.fetch,
      '/auth/email/change',
      { newEmail: 'bob@gmail.com' },
      session.accessToken
    )
    expect(change.res.status).toBe(202)
    const { token } = s.outbox.last('email_change', 'bob@gmail.com')!

    enforced.value = true
    const confirmed = await post(s.fetch, '/auth/email/change/confirm', {
      token,
    })
    expect(confirmed.res.status).toBe(403)
    expect(confirmed.body.error).toBe('SSO_REQUIRED')
  })
})

describe('M2 credential changes close the pending links', () => {
  it('a password reset invalidates an email-change link requested before', async () => {
    const { fetch, outbox, dataProvider } = await mk(
      { passwordReset: true, emailChange: true, magicLink: true },
      [ADA]
    )
    const attacker = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example' },
      attacker.accessToken
    )
    const pending = outbox.last('email_change', 'attacker@evil.example')!

    await post(fetch, '/auth/password/forgot', { email: ADA.email })
    const reset = outbox.last('password_reset', ADA.email)!
    const done = await post(fetch, '/auth/password/reset', {
      token: reset.token,
      password: 'a brand new password',
    })
    expect(done.body.status).toBe('password_reset')

    const confirmed = await post(fetch, '/auth/email/change/confirm', {
      token: pending.token,
    })
    expect(confirmed.res.status).toBe(400)
    expect(confirmed.body.error).toBe('INVALID_TOKEN')
    expect(dataProvider.tables.users.get('u1')!.email).toBe(ADA.email)
  })

  it('a password change invalidates an email-change link requested before', async () => {
    const { fetch, outbox } = await mk({ emailChange: true }, [ADA])
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example' },
      session.accessToken
    )
    const pending = outbox.last('email_change', 'attacker@evil.example')!
    const changed = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      session.accessToken
    )
    expect(changed.body.status).toBe('password_changed')

    const confirmed = await post(fetch, '/auth/email/change/confirm', {
      token: pending.token,
    })
    expect(confirmed.body.error).toBe('INVALID_TOKEN')
  })

  it('revoking the other sessions invalidates their email-change links', async () => {
    const { fetch, outbox } = await mk({ emailChange: true }, [ADA])
    const attacker = (await login(fetch, ADA.username, 'correct horse')).body
    const owner = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example' },
      attacker.accessToken
    )
    const pending = outbox.last('email_change', 'attacker@evil.example')!
    const revoked = await post(
      fetch,
      '/auth/sessions/revoke-others',
      {},
      owner.accessToken
    )
    expect(revoked.res.status).toBe(200)

    const confirmed = await post(fetch, '/auth/email/change/confirm', {
      token: pending.token,
    })
    expect(confirmed.body.error).toBe('INVALID_TOKEN')
  })

  it('a reset link sent to the old address is refused after an email change', async () => {
    const { fetch, outbox } = await mk(
      { passwordReset: true, emailChange: true },
      [ADA]
    )
    await post(fetch, '/auth/password/forgot', { email: ADA.email })
    const oldMailboxLink = outbox.last('password_reset', ADA.email)!

    const session = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'ada@new.example' },
      session.accessToken
    )
    const change = outbox.last('email_change', 'ada@new.example')!
    const confirmed = await post(fetch, '/auth/email/change/confirm', {
      token: change.token,
    })
    expect(confirmed.body.status).toBe('email_changed')

    const reset = await post(fetch, '/auth/password/reset', {
      token: oldMailboxLink.token,
      password: 'set by old mailbox',
    })
    expect(reset.res.status).toBe(400)
    expect(reset.body.error).toBe('INVALID_TOKEN')
  })

  it('notifies the current address when a change is requested', async () => {
    const { fetch, outbox } = await mk({ emailChange: true }, [ADA])
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'ada@new.example' },
      session.accessToken
    )
    expect(outbox.last('email_change_requested', ADA.email)).toMatchObject({
      userId: 'u1',
      newEmail: 'ada@new.example',
    })
  })
})

describe('M5 the same hash work for every login', () => {
  it('runs as many verifications for an unknown user as for an existing one', async () => {
    let verifications = 0
    const counting: PasswordHasher = {
      ...plainHasher,
      verify: async (password, hash) => {
        verifications++
        return plainHasher.verify(password, hash)
      },
    }
    const { fetch } = await mk({ password: { hasher: counting } }, [ADA])
    const decomposed = 'e\u0301-not-the-password'

    verifications = 0
    await login(fetch, 'nobody@example.com', decomposed)
    const unknown = verifications
    verifications = 0
    await login(fetch, ADA.username, decomposed)
    const existing = verifications

    expect(unknown).toBe(existing)
  })
})

describe('Login CSRF: cookie mode refuses other origins', () => {
  const crossSite = (body: Record<string, string>) => ({
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    },
    body: new URLSearchParams({ ...body, mode: 'cookie' }).toString(),
  })

  it('refuses a cross-site form login in cookie mode', async () => {
    const { fetch } = await mk({ cookies: { enabled: true } }, [ADA])
    const res = await fetch(
      '/auth/login',
      crossSite({ username: ADA.username, password: 'correct horse' })
    )
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('CROSS_ORIGIN_REQUEST')
    expect(cookiePairs(res)).toEqual([])
  })

  it('refuses a cross-site sign-up in cookie mode', async () => {
    const { fetch, dataProvider } = await mk({
      cookies: { enabled: true },
      signUp: true,
    })
    const res = await fetch(
      '/auth/sign-up',
      crossSite({ email: 'mallory@example.com', password: ATTACKER_PW })
    )
    expect(res.status).toBe(403)
    expect(dataProvider.tables.users.size).toBe(0)
  })
})

describe('M6 IP rate limits are never skipped', () => {
  const hammer = async (fetch: Fetch, count: number) => {
    const statuses: number[] = []
    for (let i = 0; i < count; i++) {
      const { res } = await post(fetch, '/auth/email/verify', {
        token: `guess-${i}`,
      })
      statuses.push(res.status)
    }
    return statuses
  }

  it('limits a loopback peer like any client', async () => {
    const { fetch } = await mk(
      { signUp: true, emailVerification: true },
      [],
      '127.0.0.1'
    )
    const statuses = await hammer(fetch, 12)
    expect(statuses.filter((status) => status === 429)).toHaveLength(2)
  })

  it('limits the sign-ups from loopback (5/h/IP)', async () => {
    const { fetch, dataProvider } = await mk({ signUp: true }, [], '127.0.0.1')
    for (let i = 0; i < 20; i++) {
      await post(fetch, '/auth/sign-up', {
        email: `u${i}@example.com`,
        password: 'a long password',
      })
    }
    expect(dataProvider.tables.users.size).toBe(5)
  })

  it('limits the sign-ups of an address (3/h)', async () => {
    const { fetch, outbox } = await mk(
      { signUp: true, emailVerification: true },
      [ADA]
    )
    const statuses: number[] = []
    for (let i = 0; i < 4; i++) {
      const { res } = await post(fetch, '/auth/sign-up', {
        email: ADA.email,
        password: 'a long password',
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([202, 202, 202, 429])
    expect(
      outbox.messages.filter(
        (message) => message.type === 'sign_up_existing_account'
      )
    ).toHaveLength(3)
  })

  it('warns once when requests have no client address', async () => {
    const { fetch, logger } = await mk({ signUp: true }, [], '127.0.0.1')
    await post(fetch, '/auth/email/resend', { email: ADA.email })
    await post(fetch, '/auth/sign-up', {
      email: ADA.email,
      password: 'a long password',
    })
    const warnings = logger.entries.filter(
      (entry) =>
        typeof entry.args[1] === 'string' &&
        entry.args[1].includes('without client IP address')
    )
    expect(warnings).toHaveLength(1)
  })

  it('creates no counter for a request already refused', async () => {
    const store = createMemoryRateLimitStore()
    const ip = await countersOf(
      'ip',
      [{ max: 1, window: 60, count: 'attempts' }],
      '203.0.113.9'
    )
    const email = (address: string) =>
      countersOf('email', [{ max: 3, window: 60, count: 'attempts' }], address)

    expect(
      await countAttempt(store, [...ip, ...(await email('a@example.com'))])
    ).toEqual({ retryAfter: 0, crossed: false })
    const refused = await countAttempt(store, [
      ...ip,
      ...(await email('b@example.com')),
    ])
    expect(refused.retryAfter).toBeGreaterThan(0)
    expect(refused.crossed).toBe(true)
    await countAttempt(store, [...ip, ...(await email('c@example.com'))])

    const [b] = await email('b@example.com')
    const [c] = await email('c@example.com')
    expect(await store.peek!(b!.key)).toBeUndefined()
    expect(await store.peek!(c!.key)).toBeUndefined()
  })
})

describe('Low findings', () => {
  it('magicLink.signUp creates no account while signUp.mode is closed', async () => {
    const { fetch, outbox, dataProvider } = await mk({
      signUp: { mode: 'closed' },
      magicLink: { signUp: true },
    })
    const requested = await post(fetch, '/auth/magic-link', {
      email: 'anyone@example.com',
    })
    expect(requested.res.status).toBe(202)
    expect(outbox.last('magic_link')).toBeUndefined()
    expect(dataProvider.tables.users.size).toBe(0)
  })

  it('a password change with a passkey only needs a recent second factor', async () => {
    const { fetch, dataProvider } = await mk(
      {
        mfa: { totp: { issuer: 'Notes' } },
        passkeys: createPasskeys({
          rpName: 'Notes',
          rpId: 'app.example.com',
          origins: ['https://app.example.com'],
        }),
      },
      [ADA]
    )
    // A session opened before the passkey was added.
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    dataProvider.tables.passkeys.set('pk1', {
      id: 'pk1',
      userId: 'u1',
      credentialId: 'credential',
      publicKey: 'key',
      counter: 0,
      transports: [],
      deviceType: 'multiDevice',
      backedUp: true,
      name: 'MacBook',
      aaguid: '00000000-0000-0000-0000-000000000000',
      createdAt: new Date(),
      lastUsedAt: null,
    })
    expect(session.status).toBe('authenticated')
    const changed = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      session.accessToken
    )
    expect(changed.res.status).toBe(403)
    expect(changed.body.error).toBe('MFA_REQUIRED')
  })

  it('a V1 session is not a recent authentication after its first refresh', async () => {
    const { auth, dataProvider } = await mk({}, [ADA])
    const v1Token = jwt.sign({ sub: 'u1', username: 'ada' }, keys.privateKey, {
      algorithm: 'RS256',
      issuer: '',
      expiresIn: 3600,
      jwtid: 'v1-jti',
    })
    const refresh = await newRefreshToken()
    await dataProvider.storeRefreshToken({
      ...refresh,
      userId: 'u1',
      accessTokenId: 'v1-jti',
      sessionId: 'v1-family',
      expiresAt: new Date(Date.now() + 60_000),
    })

    const migrated = await auth.refreshTokens({
      accessToken: v1Token,
      refreshToken: refresh.token,
    })
    expect(decodeJwt(migrated.accessToken).auth_time).toBe(0)
  })

  it('an impersonation session neither lists nor revokes the sessions', async () => {
    const { auth, fetch } = await mk({}, [ADA, GRACE])
    const tokens = await auth.sessions.impersonate({
      actorId: 'u2',
      userId: 'u1',
      absoluteTimeout: '15m',
    })
    const list = await call(
      fetch,
      'GET',
      '/auth/sessions',
      undefined,
      tokens.accessToken
    )
    expect(list.res.status).toBe(403)
    expect(list.body.error).toBe('IMPERSONATION_FORBIDDEN')
    const others = await post(
      fetch,
      '/auth/sessions/revoke-others',
      {},
      tokens.accessToken
    )
    expect(others.res.status).toBe(403)
  })
})

describe('Enumeration', () => {
  it('answers the sign-up of a new and of an existing address the same, without autoLogin', async () => {
    const { fetch } = await mk({ signUp: true, emailVerification: true }, [ADA])
    const known = await post(fetch, '/auth/sign-up', {
      email: ADA.email,
      password: 'a long password',
    })
    const unknown = await post(fetch, '/auth/sign-up', {
      email: 'new@example.com',
      password: 'a long password',
    })
    expect(unknown.res.status).toBe(known.res.status)
    expect(unknown.body).toEqual(known.body)
  })

  it('waits the branch without account for the average time of the branch with one', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] })
    const timing = createAnswerTiming()
    // A slow database: the work of an address with an account takes 40 ms.
    await timing.measure(async () => {
      vi.advanceTimersByTime(40)
    })

    let answered = false
    const imitated = timing.imitate().then(() => {
      answered = true
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(15)
    await imitated
    expect(answered).toBe(true)
  })
})

describe('Info: provider revocations end the access tokens at once', () => {
  it('rejects the access token of a session whose tokens the provider revoked', async () => {
    const { fetch, dataProvider } = await mk({}, [ADA])
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    expect((await me(fetch, session.accessToken)).res.status).toBe(200)

    await dataProvider.revokeUserTokens('u1')
    expect((await me(fetch, session.accessToken)).res.status).toBe(401)
  })
})
