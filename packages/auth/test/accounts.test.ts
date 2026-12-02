import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  signUpRejected,
  type AuthEvent,
  type AuthOptions,
  type MessagesOptions,
} from '../src/index.js'
import {
  createMemoryDataProvider,
  createMessageOutbox,
  type MemoryDataProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { toBase64Url } from '../src/core/secrets.js'
import { keys, plainHasher, postJson } from './support.js'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

/** An app with every account feature, over the memory data provider. */
const setup = async (
  settings: Partial<AuthOptions> = {},
  dataProvider: MemoryDataProvider = createMemoryDataProvider({
    users: [ADA],
  })
) => {
  const outbox = createMessageOutbox()
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    messages: { send: outbox.send },
    links: { baseUrl: 'https://app.example.com' },
    redirects: { allowed: ['https://app.example.com/welcome'] },
    signUp: true,
    emailVerification: { required: true },
    passwordReset: true,
    emailChange: true,
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  return { auth, fetch: fetch as Fetch, dataProvider, outbox, events }
}

const post = async (
  fetch: Fetch,
  path: string,
  body: unknown,
  token?: string
) => {
  const res = await fetch(
    path,
    postJson(body, token ? { authorization: `Bearer ${token}` } : {})
  )
  return { res, body: await res.json() }
}

const login = (fetch: Fetch, username: string, password: string) =>
  post(fetch, '/auth/login', { username, password })

const usersOf = (provider: MemoryDataProvider) => [
  ...provider.tables.users.values(),
]

afterEach(() => {
  vi.useRealTimers()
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

describe('sign-up', () => {
  it('creates an unverified account, verified by the link of its email', async () => {
    const { fetch, outbox, dataProvider, events } = await setup()
    const { verifier, challenge } = await pkcePair()

    const signUp = await post(fetch, '/auth/sign-up', {
      email: 'Grace@Example.com',
      password: 'a long password',
      redirectTo: 'https://app.example.com/welcome/tour',
      codeChallenge: challenge,
    })
    expect(signUp.res.status).toBe(202)
    expect(signUp.body).toEqual({ status: 'verification_sent' })

    const user = usersOf(dataProvider).find(
      (item) => item.email === 'grace@example.com'
    )!
    expect(user).toMatchObject({ status: 'unverified', emailVerified: false })
    expect(events.map((event) => event.type)).toEqual(['user.signed_up'])

    const message = outbox.last('email_verification', 'grace@example.com')!
    const url = new URL(message.url)
    expect(url.origin + url.pathname).toBe(
      'https://app.example.com/verify-email'
    )
    expect(url.searchParams.get('token')).toBe(message.token)
    expect(url.searchParams.get('redirectTo')).toBe(
      'https://app.example.com/welcome/tour'
    )

    const blocked = await login(fetch, 'grace@example.com', 'a long password')
    expect(blocked.res.status).toBe(403)
    expect(blocked.body).toMatchObject({ error: 'EMAIL_NOT_VERIFIED' })

    // The browser that signed up keeps its password.
    const verified = await post(fetch, '/auth/email/verify', {
      token: message.token,
      codeVerifier: verifier,
    })
    expect(verified.body).toEqual({ status: 'verified' })
    expect(user.status).toBe('active')
    expect(
      (await login(fetch, 'grace@example.com', 'a long password')).res.status
    ).toBe(200)

    const again = await post(fetch, '/auth/email/verify', {
      token: message.token,
    })
    expect(again.res.status).toBe(400)
    expect(again.body).toMatchObject({ error: 'INVALID_TOKEN' })
  })

  it('answers the same for an existing address, and notifies its owner', async () => {
    const { fetch, outbox, dataProvider, events } = await setup()

    const { res, body } = await post(fetch, '/auth/sign-up', {
      email: 'ADA@example.com',
      password: 'another password',
    })

    expect(res.status).toBe(202)
    expect(body).toEqual({ status: 'verification_sent' })
    expect(usersOf(dataProvider)).toHaveLength(1)
    expect(events).toEqual([])
    const notice = outbox.last('sign_up_existing_account')!
    expect(notice).toMatchObject({ to: 'ada@example.com', userId: 'u1' })
    expect(notice.resetUrl).toMatch(
      /^https:\/\/app\.example\.com\/reset-password\?token=/
    )
    expect(outbox.messages).toHaveLength(1)
  })

  it('drops a redirectTo outside redirects.allowed', async () => {
    const { fetch, outbox } = await setup()

    await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
      redirectTo: 'https://evil.example.com/welcome',
    })

    const { url } = outbox.last('email_verification')!
    expect(new URL(url).searchParams.has('redirectTo')).toBe(false)
  })

  it('checks the password policy, without writing anything', async () => {
    const { fetch, dataProvider, outbox } = await setup()

    const { res, body } = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'short',
    })

    expect(res.status).toBe(400)
    expect(body).toMatchObject({
      error: 'WEAK_PASSWORD',
      data: { rule: 'min_length' },
    })
    expect(usersOf(dataProvider)).toHaveLength(1)
    expect(outbox.messages).toEqual([])
  })

  it('passes the fields of signUp.schema to users.create(), which may reject', async () => {
    const dataProvider = createMemoryDataProvider({ users: [ADA] })
    const create = dataProvider.users.create
    vi.spyOn(dataProvider.users, 'create').mockImplementation(
      async (user, meta) => {
        if (user.extra.invitationCode !== 'WELCOME') {
          throw signUpRejected('INVITATION_INVALID')
        }
        return create(user, meta)
      }
    )
    const { fetch, outbox } = await setup(
      {
        signUp: {
          mode: 'invite_only',
          schema: (z) => ({
            invitationCode: z.string(),
            firstName: z.string(),
          }),
        },
      },
      dataProvider
    )

    const missing = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
    })
    expect(missing.res.status).toBe(400)
    expect(missing.body).toMatchObject({ error: 'VALIDATION_FAILED' })

    const rejected = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
      invitationCode: 'NOPE',
      firstName: 'Grace',
    })
    expect(rejected.res.status).toBe(400)
    expect(rejected.body).toMatchObject({
      error: 'SIGN_UP_REJECTED',
      data: { reason: 'INVITATION_INVALID' },
    })
    expect(outbox.messages).toEqual([])

    const accepted = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
      invitationCode: 'WELCOME',
      firstName: 'Grace',
    })
    expect(accepted.res.status).toBe(202)
    expect(
      usersOf(dataProvider).find((user) => user.email === 'grace@example.com')
    ).toMatchObject({ firstName: 'Grace', invitationCode: 'WELCOME' })
  })

  it('answers 403 SIGN_UP_DISABLED when closed', async () => {
    const { fetch } = await setup({ signUp: { mode: 'closed' } })

    const { res, body } = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
    })

    expect(res.status).toBe(403)
    expect(body).toMatchObject({ error: 'SIGN_UP_DISABLED' })
  })

  it('starts a session with autoLogin, without required verification', async () => {
    const { fetch } = await setup({
      emailVerification: undefined,
      signUp: { autoLogin: true },
    })

    const { res, body } = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
    })

    expect(res.status).toBe(200)
    expect(body).toMatchObject({
      status: 'authenticated',
      userId: expect.any(String),
      accessToken: expect.any(String),
    })
    expect(decodeJwt(body.accessToken)).toMatchObject({
      sub: body.userId,
      amr: ['pwd'],
    })
  })
})

describe('email verification', () => {
  const unverified: MemoryUser = {
    id: 'u2',
    username: 'grace@example.com',
    email: 'grace@example.com',
    emailVerified: false,
    status: 'unverified',
    passwordHash: 'plain:a long password',
  }

  it('resends a link to unverified addresses only, invalidating the previous one', async () => {
    const { fetch, outbox } = await setup(
      {},
      createMemoryDataProvider({ users: [ADA, unverified] })
    )

    for (const email of ['grace@example.com', 'grace@example.com']) {
      const { res, body } = await post(fetch, '/auth/email/resend', { email })
      expect(res.status).toBe(202)
      expect(body).toEqual({ status: 'accepted' })
    }
    for (const email of ['ada@example.com', 'nobody@example.com']) {
      expect(
        (await post(fetch, '/auth/email/resend', { email })).res.status
      ).toBe(202)
    }
    expect(outbox.messages.map((message) => message.to)).toEqual([
      'grace@example.com',
      'grace@example.com',
    ])

    const [first, second] = outbox.messages as { token: string }[]
    expect(
      (await post(fetch, '/auth/email/verify', { token: first!.token })).res
        .status
    ).toBe(400)
    expect(
      (await post(fetch, '/auth/email/verify', { token: second!.token })).res
        .status
    ).toBe(200)
  })

  it('consumes a token once under concurrent uses', async () => {
    const { fetch, outbox } = await setup(
      {},
      createMemoryDataProvider({ users: [ADA, unverified] })
    )
    await post(fetch, '/auth/email/resend', { email: 'grace@example.com' })
    const { token } = outbox.last('email_verification')!

    const statuses = await Promise.all(
      [1, 2].map(
        async () =>
          (await post(fetch, '/auth/email/verify', { token })).res.status
      )
    )

    expect(statuses.sort()).toEqual([200, 400])
  })

  it('starts a session with emailVerification.autoLogin', async () => {
    const { fetch, outbox } = await setup(
      { emailVerification: { required: true, autoLogin: true } },
      createMemoryDataProvider({ users: [ADA, unverified] })
    )
    await post(fetch, '/auth/email/resend', { email: 'grace@example.com' })

    const { body } = await post(fetch, '/auth/email/verify', {
      token: outbox.last('email_verification')!.token,
    })

    expect(body).toMatchObject({ status: 'verified', userId: 'u2' })
    expect(decodeJwt(body.accessToken)).toMatchObject({
      auth_method: 'magic_link',
      amr: ['email'],
    })
  })

  it('limits the requests per address', async () => {
    const { fetch } = await setup()

    const statuses = []
    for (let index = 0; index < 4; index++) {
      const { res } = await post(fetch, '/auth/email/resend', {
        email: 'grace@example.com',
      })
      statuses.push(res.status)
    }

    expect(statuses).toEqual([202, 202, 202, 429])
  })
})

describe('password reset', () => {
  it('sends a link to existing accounts only, with the same answer', async () => {
    const { fetch, outbox, events } = await setup()

    for (const email of ['ada@example.com', 'nobody@example.com']) {
      const { res, body } = await post(fetch, '/auth/password/forgot', {
        email,
      })
      expect(res.status).toBe(202)
      expect(body).toEqual({ status: 'accepted' })
    }

    expect(outbox.messages).toEqual([
      expect.objectContaining({
        type: 'password_reset',
        to: 'ada@example.com',
        userId: 'u1',
      }),
    ])
    expect(events.map((event) => event.type)).toEqual([
      'password.reset_requested',
    ])
  })

  it('sets the password, revokes the sessions and notifies the user', async () => {
    const { fetch, outbox, events } = await setup()
    const session = (await login(fetch, 'ada@example.com', 'correct horse'))
      .body
    await post(fetch, '/auth/password/forgot', { email: 'ada@example.com' })
    const { token } = outbox.last('password_reset')!

    const weak = await post(fetch, '/auth/password/reset', {
      token,
      password: 'ada',
    })
    expect(weak.res.status).toBe(400)
    expect(weak.body).toMatchObject({ error: 'WEAK_PASSWORD' })

    const reset = await post(fetch, '/auth/password/reset', {
      token,
      password: 'a brand new password',
    })
    expect(reset.body).toEqual({ status: 'password_reset' })

    expect(
      (await login(fetch, 'ada@example.com', 'correct horse')).res.status
    ).toBe(401)
    expect(
      (await login(fetch, 'ada@example.com', 'a brand new password')).res.status
    ).toBe(200)
    expect(
      (
        await post(fetch, '/auth/refresh', {
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
        })
      ).res.status
    ).toBe(401)
    expect(outbox.last('password_changed')).toMatchObject({
      to: 'ada@example.com',
    })
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'password.reset',
        'password.changed',
        'session.revoked_all',
      ])
    )
    expect(
      events.find((event) => event.type === 'session.revoked_all')
    ).toMatchObject({ reason: 'password_reset' })

    const reused = await post(fetch, '/auth/password/reset', {
      token,
      password: 'yet another password',
    })
    expect(reused.body).toMatchObject({ error: 'INVALID_TOKEN' })
  })

  it('invalidates the previous links at each request', async () => {
    const { fetch, outbox } = await setup()
    await post(fetch, '/auth/password/forgot', { email: 'ada@example.com' })
    const first = outbox.last('password_reset')!.token
    await post(fetch, '/auth/password/forgot', { email: 'ada@example.com' })

    const { body } = await post(fetch, '/auth/password/reset', {
      token: first,
      password: 'a brand new password',
    })

    expect(body).toMatchObject({ error: 'INVALID_TOKEN' })
  })
})

describe('password change', () => {
  it('changes the password, keeps the current session and revokes the others', async () => {
    const { fetch, outbox, events } = await setup()
    const other = (await login(fetch, 'ada@example.com', 'correct horse')).body
    const current = (await login(fetch, 'ada@example.com', 'correct horse'))
      .body

    const wrong = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'wrong', newPassword: 'a brand new password' },
      current.accessToken
    )
    expect(wrong.res.status).toBe(401)
    expect(wrong.body).toMatchObject({ error: 'INVALID_PASSWORD' })

    const same = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'correct horse' },
      current.accessToken
    )
    expect(same.body).toMatchObject({
      error: 'WEAK_PASSWORD',
      data: { rule: 'same_as_current' },
    })

    const changed = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      current.accessToken
    )
    expect(changed.body).toEqual({ status: 'password_changed' })

    const me = (token: string) =>
      fetch('/auth/me', { headers: { authorization: `Bearer ${token}` } })
    expect((await me(current.accessToken)).status).toBe(200)
    expect((await me(other.accessToken)).status).toBe(401)
    expect(outbox.last('password_changed')).toMatchObject({ userId: 'u1' })
    expect(events.at(-1)).toMatchObject({
      type: 'password.changed',
      via: 'change',
    })
  })

  it('answers 409 PASSWORD_NOT_SET for an account without password', async () => {
    const { fetch, auth } = await setup(
      {},
      createMemoryDataProvider({ users: [{ ...ADA, passwordHash: null }] })
    )
    const { accessToken } = await auth.generateTokensForUser({ userId: 'u1' })

    const { res, body } = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'x', newPassword: 'a brand new password' },
      accessToken
    )

    expect(res.status).toBe(409)
    expect(body).toMatchObject({ error: 'PASSWORD_NOT_SET' })
  })

  it('limits the wrong current passwords per user', async () => {
    const { fetch } = await setup({
      rateLimits: {
        stepUp: { user: { max: 2, window: '15m', count: 'failures' } },
      },
    })
    const { accessToken } = (
      await login(fetch, 'ada@example.com', 'correct horse')
    ).body
    const change = (currentPassword: string) =>
      post(
        fetch,
        '/auth/password/change',
        { currentPassword, newPassword: 'a brand new password' },
        accessToken
      )

    expect((await change('wrong')).res.status).toBe(401)
    expect((await change('wrong')).res.status).toBe(401)
    const blocked = await change('correct horse')
    expect(blocked.res.status).toBe(429)
    expect(blocked.body).toMatchObject({ error: 'TOO_MANY_REQUESTS' })
  })

  it('is forbidden to impersonation sessions', async () => {
    const { fetch, auth } = await setup()
    const tokens = await auth.sessions.impersonate({
      actorId: 'staff',
      userId: 'u1',
      absoluteTimeout: '15m',
    })

    const { res, body } = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      tokens.accessToken
    )

    expect(res.status).toBe(403)
    expect(body).toMatchObject({ error: 'IMPERSONATION_FORBIDDEN' })
  })
})

describe('email change', () => {
  it('confirms the new address, revokes the sessions and notifies the old one', async () => {
    const { fetch, outbox, dataProvider, events } = await setup()
    const { accessToken } = (
      await login(fetch, 'ada@example.com', 'correct horse')
    ).body

    const requested = await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'Ada@Lovelace.dev', currentPassword: 'correct horse' },
      accessToken
    )
    expect(requested.res.status).toBe(202)
    const message = outbox.last('email_change')!
    expect(message.to).toBe('ada@lovelace.dev')
    expect(events.at(-1)).toMatchObject({
      type: 'user.email_change_requested',
      newEmailHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    })

    // The link is confirmed in a session of the user who asked it.
    const confirmed = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: message.token },
      accessToken
    )
    expect(confirmed.body).toEqual({ status: 'email_changed' })
    expect(dataProvider.tables.users.get('u1')).toMatchObject({
      email: 'ada@lovelace.dev',
    })
    expect(outbox.last('email_changed')).toMatchObject({
      to: 'ada@example.com',
      newEmail: 'ada@lovelace.dev',
    })
    expect(
      (
        await fetch('/auth/me', {
          headers: { authorization: `Bearer ${accessToken}` },
        })
      ).status
    ).toBe(401)
  })

  it('requires the current password or a recent authentication', async () => {
    const { fetch } = await setup()
    const { accessToken } = (
      await login(fetch, 'ada@example.com', 'correct horse')
    ).body
    const request = (body: object) =>
      post(fetch, '/auth/email/change', body, accessToken)

    expect((await request({ newEmail: 'ada@lovelace.dev' })).res.status).toBe(
      202
    )

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 })
    const stale = await request({ newEmail: 'ada@lovelace.dev' })
    expect(stale.res.status).toBe(403)
    expect(stale.body).toMatchObject({ error: 'REAUTHENTICATION_REQUIRED' })

    const wrong = await request({
      newEmail: 'ada@lovelace.dev',
      currentPassword: 'wrong',
    })
    expect(wrong.body).toMatchObject({ error: 'INVALID_PASSWORD' })
  })

  it('sends nothing for an address in use, and answers 409 when it is taken meanwhile', async () => {
    const grace: MemoryUser = {
      id: 'u2',
      username: 'grace@example.com',
      email: 'grace@example.com',
      emailVerified: true,
      passwordHash: 'plain:a long password',
    }
    const dataProvider = createMemoryDataProvider({ users: [ADA, grace] })
    const { fetch, outbox } = await setup({}, dataProvider)
    const { accessToken } = (
      await login(fetch, 'ada@example.com', 'correct horse')
    ).body

    const used = await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'grace@example.com' },
      accessToken
    )
    expect(used.res.status).toBe(202)
    expect(outbox.messages).toEqual([])

    await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'ada@lovelace.dev' },
      accessToken
    )
    dataProvider.tables.users.get('u2')!.email = 'ada@lovelace.dev'
    const taken = await post(
      fetch,
      '/auth/email/change/confirm',
      { token: outbox.last('email_change')!.token },
      accessToken
    )
    expect(taken.res.status).toBe(409)
    expect(taken.body).toMatchObject({ error: 'EMAIL_TAKEN' })
  })
})

describe('message delivery', () => {
  it('sends in the transaction of the step, which a failure rolls back', async () => {
    const providers: unknown[] = []
    const send = vi.fn<MessagesOptions['send']>(async (_message, context) => {
      providers.push(context.provider)
      throw new Error('SMTP down')
    })
    const dataProvider = createMemoryDataProvider({ users: [ADA] })
    const { fetch } = await setup(
      { messages: { send, timing: 'in_transaction' } },
      dataProvider
    )

    const { res, body } = await post(fetch, '/auth/sign-up', {
      email: 'grace@example.com',
      password: 'a long password',
    })

    expect(res.status).toBe(503)
    expect(body).toMatchObject({ error: 'PROVIDER_UNAVAILABLE' })
    expect(usersOf(dataProvider)).toHaveLength(1)
    expect(dataProvider.tables.tokens.size).toBe(0)
    expect(send).toHaveBeenCalledOnce()
  })

  it('reports a failed link of an email change, not of a forgotten password', async () => {
    const send = vi.fn<MessagesOptions['send']>(async () => {
      throw new Error('SMTP down')
    })
    const { fetch } = await setup({ messages: { send } })

    expect(
      (await post(fetch, '/auth/password/forgot', { email: 'ada@example.com' }))
        .res.status
    ).toBe(202)
    const { accessToken } = (
      await login(fetch, 'ada@example.com', 'correct horse')
    ).body
    const change = await post(
      fetch,
      '/auth/email/change',
      { newEmail: 'ada@lovelace.dev' },
      accessToken
    )
    expect(change.res.status).toBe(503)
  })

  it('gives the locale of the request to messages.send', async () => {
    const send = vi.fn<MessagesOptions['send']>(async () => {})
    const { fetch } = await setup({ messages: { send } })

    await fetch(
      '/auth/password/forgot',
      postJson(
        { email: 'ada@example.com' },
        { 'accept-language': 'fr-CA,fr;q=0.8' }
      )
    )
    await vi.waitFor(() => expect(send).toHaveBeenCalled())

    expect(send.mock.calls[0]![1]).toMatchObject({ locale: 'fr-CA' })
  })
})

describe('createAuth() checks', () => {
  const base = {
    keys,
    issuer: 'https://api.example.com',
    dataProvider: createMemoryDataProvider(),
  }

  it('requires messages and links for the features that send links', () => {
    expect(() => createAuth({ ...base, passwordReset: true })).toThrow(
      'createAuth(): passwordReset requires messages (messages.send()) and links (links.baseUrl or links.build()).'
    )
  })

  it('names the store methods a feature lacks', () => {
    const provider: Partial<MemoryDataProvider> = createMemoryDataProvider()
    delete provider.tokens
    expect(() =>
      createAuth({
        ...base,
        dataProvider: provider as MemoryDataProvider,
        messages: { send: async () => {} },
        links: { baseUrl: 'https://app.example.com' },
        emailChange: true,
      })
    ).toThrow(
      'createAuth(): emailChange requires dataProvider.tokens.create(), dataProvider.tokens.find(), dataProvider.tokens.consume(), dataProvider.tokens.invalidate().'
    )
  })

  it('rejects autoLogin at sign-up with a required verification', () => {
    expect(() =>
      createAuth({
        ...base,
        signUp: { autoLogin: true },
        emailVerification: { required: true },
      })
    ).toThrow('signUp.autoLogin cannot be true with emailVerification.required')
  })

  it('rejects invalid links and redirects', () => {
    expect(() => createAuth({ ...base, links: {} })).toThrow(
      'createAuth(): links needs a baseUrl or a build().'
    )
    expect(() =>
      createAuth({ ...base, redirects: { allowed: ['app.example.com'] } })
    ).toThrow('createAuth(): redirects.allowed: "app.example.com"')
    expect(() =>
      createAuth({ ...base, signUp: { mode: 'open', extra: 1 } as never })
    ).toThrow('createAuth(): unknown option "signUp.extra".')
  })

  it('types the services of the enabled features', () => {
    const auth = createAuth({
      ...base,
      messages: { send: async () => {} },
      links: { baseUrl: 'https://app.example.com' },
      passwordReset: true,
    })
    expect(typeof auth.passwordReset.request).toBe('function')
    // @ts-expect-error signUp is off
    expect(auth.signUp).toBeUndefined()
  })
})
