// Regression tests of the security review of the accounts, sessions and
// rate limits: each one fails on the vulnerable code.
import { createMemoryRateLimitStore } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import jwt from 'jsonwebtoken'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAnswerTiming, NO_REQUEST } from '../src/accounts/shared.js'
import { toBase64Url } from '../src/core/secrets.js'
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
  createVirtualAuthenticator,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type MemoryDataProvider,
  type MemoryUser,
  type VirtualCreationOptions,
  type VirtualRequestOptions,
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
    const { auth, fetch, outbox, dataProvider } = await mk({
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
    // The owner, logged in after the claim, cannot use the link.
    const victim = (await dataProvider.users.findByEmail(VICTIM))!
    const owner = await auth.generateTokensForUser({ userId: victim.userId })
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: pending.token },
      owner.accessToken
    )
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
    const confirmed = await post(
      s.fetch,
      '/auth/email/change/confirm',
      { token },
      session.accessToken
    )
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

    const owner = (await login(fetch, ADA.username, 'a brand new password'))
      .body
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: pending.token },
      owner.accessToken
    )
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

    const again = (await login(fetch, ADA.username, 'a brand new password'))
      .body
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: pending.token },
      again.accessToken
    )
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

    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: pending.token },
      owner.accessToken
    )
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
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: change.token },
      session.accessToken
    )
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

/** A PKCE pair: a verifier, and its S256 challenge. */
const pkcePair = async () => {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  )
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) }
}

const seedTrustedDevice = (dataProvider: MemoryDataProvider, userId: string) =>
  dataProvider.trustedDevices.create({
    userId,
    tokenHash: `device-${userId}`,
    label: 'Laptop',
    expiresAt: new Date(Date.now() + 86_400_000),
    meta: NO_REQUEST,
  })

/** Credentials of every kind, set by whoever has a session of the user. */
const seedCredentials = async (
  dataProvider: MemoryDataProvider,
  userId: string
) => {
  await dataProvider.passkeys.create({
    userId,
    credentialId: `credential-${userId}`,
    publicKey: 'key',
    counter: 0,
    transports: [],
    deviceType: 'multiDevice',
    backedUp: true,
    name: 'Attacker key',
    aaguid: '00000000-0000-0000-0000-000000000000',
  })
  await dataProvider.identities.create({
    userId,
    provider: 'idp',
    subject: `subject-${userId}`,
    email: 'attacker@evil.example',
    tokens: null,
  })
  const { factorId } = await dataProvider.mfa.createFactor({
    userId,
    type: 'totp',
    label: null,
    secret: null,
    phoneNumber: null,
  })
  await dataProvider.mfa.verifyFactor(factorId, new Date(), {
    makePrimary: true,
  })
  await dataProvider.mfa.replaceRecoveryCodes(userId, ['k1.code'])
  await seedTrustedDevice(dataProvider, userId)
}

const credentialsOf = async (
  dataProvider: MemoryDataProvider,
  userId: string
) => ({
  passkeys: (await dataProvider.passkeys.list(userId)).length,
  identities: (await dataProvider.identities.listByUser(userId)).length,
  factors: (await dataProvider.mfa.listFactors(userId)).length,
  recoveryCodes: await dataProvider.mfa.countRecoveryCodes(userId),
  trustedDevices: (await dataProvider.trustedDevices.list(userId)).length,
})

const NO_CREDENTIALS = {
  passkeys: 0,
  identities: 0,
  factors: 0,
  recoveryCodes: 0,
  trustedDevices: 0,
}

const MFA = {
  totp: { issuer: 'Notes' },
  recoveryCodes: true,
  trustedDevices: true,
} as const

describe('R1 a claim removes every credential set before the proof', () => {
  it('a magic link removes the passkeys, identities, factors and devices (defaults)', async () => {
    const { fetch, outbox, dataProvider } = await mk({
      signUp: true,
      magicLink: true,
      mfa: MFA,
    })
    const attacker = (
      await post(fetch, '/auth/sign-up', {
        email: VICTIM,
        password: ATTACKER_PW,
      })
    ).body
    expect(attacker.status).toBe('authenticated')
    await seedCredentials(dataProvider, attacker.userId!)

    await post(fetch, '/auth/magic-link', { email: VICTIM })
    const { token } = outbox.last('magic_link', VICTIM)!
    const verified = await post(fetch, '/auth/magic-link/verify', { token })
    // The factor of the attacker does not lock the owner out.
    expect(verified.body.status).toBe('authenticated')
    expect(await credentialsOf(dataProvider, attacker.userId!)).toEqual(
      NO_CREDENTIALS
    )
    expect(outbox.last('account_claimed', VICTIM)).toMatchObject({
      userId: attacker.userId,
      passwordRemoved: true,
    })
  })

  it('a passkey registered before the claim no longer logs in', async () => {
    const rpId = 'app.example.com'
    const origin = 'https://app.example.com'
    const { fetch, outbox } = await mk({
      signUp: true,
      magicLink: true,
      passkeys: createPasskeys({ rpName: 'Notes', rpId, origins: [origin] }),
    })
    const attacker = (
      await post(fetch, '/auth/sign-up', {
        email: VICTIM,
        password: ATTACKER_PW,
      })
    ).body
    const authenticator = createVirtualAuthenticator({ rpId, origin })
    const options = (
      await post(
        fetch,
        '/auth/passkeys/registration/options',
        {},
        attacker.accessToken
      )
    ).body as unknown as {
      challengeToken: string
      options: VirtualCreationOptions
    }
    const registered = await post(
      fetch,
      '/auth/passkeys/registration',
      {
        challengeToken: options.challengeToken,
        response: await authenticator.createCredential(options.options),
        name: 'Attacker key',
      },
      attacker.accessToken
    )
    expect(registered.res.status).toBe(200)

    await post(fetch, '/auth/magic-link', { email: VICTIM })
    const { token } = outbox.last('magic_link', VICTIM)!
    await post(fetch, '/auth/magic-link/verify', { token })

    const loginOptions = (await post(fetch, '/auth/passkeys/login/options', {}))
      .body as unknown as {
      challengeToken: string
      options: VirtualRequestOptions
    }
    const passkeyLogin = await post(fetch, '/auth/passkeys/login', {
      challengeToken: loginOptions.challengeToken,
      response: await authenticator.getAssertion(loginOptions.options),
    })
    expect(passkeyLogin.res.status).toBe(401)
    expect(passkeyLogin.body.accessToken).toBeUndefined()
  })

  it('a password reset of an unverified account claims it, then sets the password', async () => {
    const { fetch, outbox, dataProvider } = await mk({
      signUp: true,
      passwordReset: true,
      mfa: MFA,
    })
    const attacker = (
      await post(fetch, '/auth/sign-up', {
        email: VICTIM,
        password: ATTACKER_PW,
      })
    ).body
    await seedCredentials(dataProvider, attacker.userId!)

    await post(fetch, '/auth/password/forgot', { email: VICTIM })
    const { token } = outbox.last('password_reset', VICTIM)!
    const reset = await post(fetch, '/auth/password/reset', {
      token,
      password: 'the password of the owner',
    })
    expect(reset.res.status).toBe(200)

    expect(await credentialsOf(dataProvider, attacker.userId!)).toEqual(
      NO_CREDENTIALS
    )
    expect(dataProvider.tables.users.get(attacker.userId!)).toMatchObject({
      emailVerified: true,
    })
    expect(outbox.last('account_claimed', VICTIM)).toBeDefined()
    expect((await me(fetch, attacker.accessToken)).res.status).toBe(401)
    expect(
      (await login(fetch, VICTIM, 'the password of the owner')).res.status
    ).toBe(200)
  })

  it('a password reset of a verified account keeps its credentials', async () => {
    const { fetch, outbox, dataProvider } = await mk(
      { passwordReset: true, mfa: MFA },
      [ADA]
    )
    await seedCredentials(dataProvider, 'u1')
    await post(fetch, '/auth/password/forgot', { email: ADA.email })
    const { token } = outbox.last('password_reset', ADA.email)!
    await post(fetch, '/auth/password/reset', {
      token,
      password: 'a brand new password',
    })
    expect(await credentialsOf(dataProvider, 'u1')).toMatchObject({
      passkeys: 1,
      identities: 1,
      factors: 1,
      recoveryCodes: 1,
    })
    expect(outbox.last('account_claimed')).toBeUndefined()
  })
})

describe('R2 the verification link is bound to the browser that signed up', () => {
  it('a link opened without the verifier of the sign-up removes the password', async () => {
    const { fetch, outbox, dataProvider } = await mk({
      signUp: true,
      emailVerification: { required: true },
      mfa: MFA,
    })
    const { challenge } = await pkcePair()
    const signUp = await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: ATTACKER_PW,
      codeChallenge: challenge,
    })
    expect(signUp.res.status).toBe(202)
    const { token, userId } = outbox.last('email_verification', VICTIM)!
    await seedCredentials(dataProvider, userId)

    const verified = await post(fetch, '/auth/email/verify', { token })
    expect(verified.body).toEqual({ status: 'verified', passwordRemoved: true })
    const after = await login(fetch, VICTIM, ATTACKER_PW)
    expect(after.res.status).toBe(401)
    expect(await credentialsOf(dataProvider, userId)).toEqual(NO_CREDENTIALS)
    expect(outbox.last('account_claimed', VICTIM)).toMatchObject({
      passwordRemoved: true,
    })
  })

  it('a wrong verifier asks the password, and claims nothing', async () => {
    const { fetch, outbox } = await mk({
      signUp: true,
      emailVerification: true,
    })
    await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: ATTACKER_PW,
      codeChallenge: (await pkcePair()).challenge,
    })
    const { token } = outbox.last('email_verification', VICTIM)!
    const verified = await post(fetch, '/auth/email/verify', {
      token,
      codeVerifier: (await pkcePair()).verifier,
    })
    expect(verified.res.status).toBe(400)
    expect(verified.body.error).toBe('INVALID_CODE_VERIFIER')
    // Nothing claimed: the password still logs in (verification optional).
    expect((await login(fetch, VICTIM, ATTACKER_PW)).res.status).toBe(200)
    // Without verifier nor password, the owner of the address claims it.
    const claimed = await post(fetch, '/auth/email/verify', { token })
    expect(claimed.body.passwordRemoved).toBe(true)
    expect((await login(fetch, VICTIM, ATTACKER_PW)).res.status).toBe(401)
  })

  it('the verifier of the sign-up keeps the password', async () => {
    const { fetch, outbox } = await mk({
      signUp: true,
      emailVerification: { required: true },
    })
    const { verifier, challenge } = await pkcePair()
    await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: 'the password of the owner',
      codeChallenge: challenge,
    })
    const { token } = outbox.last('email_verification', VICTIM)!
    const verified = await post(fetch, '/auth/email/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(verified.body).toEqual({ status: 'verified' })
    expect(
      (await login(fetch, VICTIM, 'the password of the owner')).res.status
    ).toBe(200)
    expect(outbox.last('account_claimed')).toBeUndefined()
  })

  it('a resend link carries no challenge of its own', async () => {
    const { fetch, outbox } = await mk({
      signUp: true,
      emailVerification: { required: true },
    })
    await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: 'the password of the owner',
    })
    const { verifier, challenge } = await pkcePair()
    await post(fetch, '/auth/email/resend', {
      email: VICTIM,
      codeChallenge: challenge,
    })
    const { token } = outbox.last('email_verification', VICTIM)!
    const verified = await post(fetch, '/auth/email/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(verified.body.error).toBe('INVALID_CODE_VERIFIER')
  })
})

describe('R3 an email change needs the second factor of the user', () => {
  it('refuses a request from a session without a recent second factor', async () => {
    const { fetch, dataProvider, outbox } = await mk(
      { emailChange: true, mfa: MFA },
      [ADA]
    )
    // A session of one factor: opened before the enrollment.
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    await seedCredentials(dataProvider, 'u1')

    const change = await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example', currentPassword: 'correct horse' },
      session.accessToken
    )
    expect(change.res.status).toBe(403)
    expect(change.body.error).toBe('MFA_REQUIRED')
    expect(outbox.last('email_change')).toBeUndefined()
  })

  it('a confirmed change revokes the trusted devices', async () => {
    const { fetch, dataProvider, outbox } = await mk(
      { emailChange: true, mfa: MFA },
      [ADA]
    )
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    await seedTrustedDevice(dataProvider, 'u1')
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'ada@new.example', currentPassword: 'correct horse' },
      session.accessToken
    )
    const { token } = outbox.last('email_change', 'ada@new.example')!
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token },
      session.accessToken
    )
    expect(confirmed.res.status).toBe(200)
    expect(await dataProvider.trustedDevices.list('u1')).toEqual([])
  })
})

describe('R6 the limits of the requests without client address are logged', () => {
  it('logs each 429 of a request without client address at error', async () => {
    const { fetch, logger } = await mk({ signUp: true }, [], '127.0.0.1')
    const statuses = []
    for (let i = 0; i < 7; i++) {
      const { res } = await post(fetch, '/auth/sign-up', {
        email: `user${i}@example.com`,
        password: 'a long password',
      })
      statuses.push(res.status)
    }
    expect(statuses.filter((status) => status === 429)).toHaveLength(2)
    const errors = logger.entries.filter(
      (entry) =>
        entry.level === 'error' &&
        typeof entry.args[1] === 'string' &&
        entry.args[1].includes('rate limit')
    )
    expect(errors).toHaveLength(2)
  })

  it('logs no error for the 429 of a client with an address', async () => {
    const { fetch, logger } = await mk({ signUp: true }, [], '203.0.113.9')
    for (let i = 0; i < 7; i++) {
      await post(fetch, '/auth/sign-up', {
        email: `user${i}@example.com`,
        password: 'a long password',
      })
    }
    expect(logger.entries.filter((entry) => entry.level === 'error')).toEqual(
      []
    )
  })
})

describe('Low findings, second pass', () => {
  it('revoking a session invalidates the pending email-change links', async () => {
    const { fetch, outbox } = await mk({ emailChange: true }, [ADA])
    const first = (await login(fetch, ADA.username, 'correct horse')).body
    const second = (await login(fetch, ADA.username, 'correct horse')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example', currentPassword: 'correct horse' },
      first.accessToken
    )
    const { token } = outbox.last('email_change', 'attacker@evil.example')!

    const sessionId = decodeJwt(first.accessToken!).sid as string
    const revoked = await call(
      fetch,
      'DELETE',
      `/auth/sessions/${sessionId}`,
      undefined,
      second.accessToken
    )
    expect(revoked.res.status).toBe(200)
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token },
      second.accessToken
    )
    expect(confirmed.res.status).toBe(400)
    expect(confirmed.body.error).toBe('INVALID_TOKEN')
  })

  it('a refresh token reuse invalidates the pending email-change links', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { fetch, outbox } = await mk({ emailChange: true }, [ADA])
    const session = (await login(fetch, ADA.username, 'correct horse')).body
    const rotated = await post(fetch, '/auth/refresh', {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
    })
    expect(rotated.res.status).toBe(200)
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'attacker@evil.example', currentPassword: 'correct horse' },
      rotated.body.accessToken
    )
    const { token } = outbox.last('email_change', 'attacker@evil.example')!

    vi.setSystemTime(Date.now() + 60_000)
    const reused = await post(fetch, '/auth/refresh', {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
    })
    expect(reused.res.status).toBe(401)
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token },
      (await login(fetch, ADA.username, 'correct horse')).body.accessToken
    )
    expect(confirmed.res.status).toBe(400)
  })

  it('an impersonation session cannot log the user out everywhere', async () => {
    const { auth, fetch } = await mk({}, [ADA, GRACE])
    const own = (await login(fetch, ADA.username, 'correct horse')).body
    const tokens = await auth.sessions.impersonate({
      actorId: 'u2',
      userId: 'u1',
      absoluteTimeout: '15m',
    })
    const withAccessToken = await post(
      fetch,
      '/auth/logout',
      { scope: 'all' },
      tokens.accessToken
    )
    expect(withAccessToken.res.status).toBe(403)
    expect(withAccessToken.body.error).toBe('IMPERSONATION_FORBIDDEN')
    const withRefreshToken = await post(fetch, '/auth/logout', {
      scope: 'all',
      refreshToken: tokens.refreshToken,
    })
    expect(withRefreshToken.res.status).toBe(403)
    expect(withRefreshToken.body.error).toBe('IMPERSONATION_FORBIDDEN')
    expect((await me(fetch, own.accessToken)).res.status).toBe(200)
  })
})

describe('Fourth pass: email change confirmation and verification resend', () => {
  it('confirms an email change with a session of the requester only', async () => {
    const { fetch, outbox, dataProvider } = await mk({ emailChange: true }, [
      ADA,
      GRACE,
    ])
    // The attacker asks the address of the victim for their own account.
    const attacker = (await login(fetch, GRACE.username, 'battery staple')).body
    await post(
      fetch,
      '/auth/email/change',
      { newEmail: VICTIM, currentPassword: 'battery staple' },
      attacker.accessToken
    )
    const { token } = outbox.last('email_change', VICTIM)!

    // The victim clicks the link: without a session, or with a session
    // of another account, nothing changes.
    const anonymous = await post(fetch, '/auth/email/change/confirm', {
      token,
    })
    expect(anonymous.res.status).toBe(401)
    const victim = (await login(fetch, ADA.username, 'correct horse')).body
    const otherUser = await post(
      fetch,
      '/auth/email/change/confirm',
      { token },
      victim.accessToken
    )
    expect(otherUser.res.status).toBe(400)
    expect(otherUser.body.error).toBe('INVALID_TOKEN')
    expect(dataProvider.tables.users.get('u2')!.email).toBe(GRACE.email)

    // The link is not used up: the requester confirms it.
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token },
      attacker.accessToken
    )
    expect(confirmed.body.status).toBe('email_changed')
  })

  it('a resend asked by someone else does not remove the password of the owner', async () => {
    const { fetch, outbox } = await mk({
      signUp: true,
      emailVerification: { required: true },
    })
    const { verifier, challenge } = await pkcePair()
    await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: 'the password of the owner',
      codeChallenge: challenge,
    })
    // Someone else asks a new link, with a challenge of their own.
    await post(fetch, '/auth/email/resend', {
      email: VICTIM,
      codeChallenge: (await pkcePair()).challenge,
    })
    const { token } = outbox.last('email_verification', VICTIM)!

    // The browser of the sign-up opens it: the password is asked, the
    // account is not claimed.
    const withVerifier = await post(fetch, '/auth/email/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(withVerifier.res.status).toBe(400)
    expect(withVerifier.body.error).toBe('INVALID_CODE_VERIFIER')
    const wrong = await post(fetch, '/auth/email/verify', {
      token,
      password: 'not the password',
    })
    expect(wrong.res.status).toBe(401)
    expect(wrong.body.error).toBe('INVALID_PASSWORD')
    const verified = await post(fetch, '/auth/email/verify', {
      token,
      password: 'the password of the owner',
    })
    expect(verified.body).toEqual({ status: 'verified' })
    expect(
      (await login(fetch, VICTIM, 'the password of the owner')).res.status
    ).toBe(200)
    expect(outbox.last('account_claimed')).toBeUndefined()
  })

  it('the password of the account keeps it on another device', async () => {
    const { fetch, outbox } = await mk({
      signUp: true,
      emailVerification: { required: true },
    })
    await post(fetch, '/auth/sign-up', {
      email: VICTIM,
      password: 'the password of the owner',
      codeChallenge: (await pkcePair()).challenge,
    })
    const { token } = outbox.last('email_verification', VICTIM)!
    const verified = await post(fetch, '/auth/email/verify', {
      token,
      password: 'the password of the owner',
    })
    expect(verified.body).toEqual({ status: 'verified' })
  })
})
