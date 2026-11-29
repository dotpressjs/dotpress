import { createTestApp } from '@dotpress/testing'
import { HttpError } from '@dotpress/core'
import { decodeJwt } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  type AuthEvent,
  type AuthOptions,
  type HandoffService,
  type MagicLinkService,
  type PasswordResetService,
} from '../src/index.js'
import {
  createMemoryDataProvider,
  createMessageOutbox,
  type MemoryDataProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { toBase64Url } from '../src/core/secrets.js'
import { cookiesOf, keys, plainHasher, postJson } from './support.js'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

afterEach(() => {
  vi.useRealTimers()
})
const setup = async (
  settings: Partial<AuthOptions> = {},
  users: MemoryUser[] = [ADA]
) => {
  const dataProvider: MemoryDataProvider = createMemoryDataProvider({ users })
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
    redirects: { allowed: ['https://app.example.com/notes'] },
    magicLink: true,
    handoff: true,
    passwordReset: true,
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  // The options are typed loosely here: the services are typed by hand.
  const services = auth as typeof auth & {
    magicLink: MagicLinkService
    handoff: HandoffService
    passwordReset: PasswordResetService
  }
  return { auth: services, fetch: fetch as Fetch, dataProvider, outbox, events }
}

const post = async (fetch: Fetch, path: string, body: unknown) => {
  const res = await fetch(path, postJson(body))
  return { res, body: await res.json() }
}

/** A PKCE pair: a verifier, and its S256 challenge. */
const pkcePair = async () => {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  )
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) }
}

/** Requests a link, and returns the token of its email. */
const requestLink = async (
  fetch: Fetch,
  outbox: ReturnType<typeof createMessageOutbox>,
  body: Record<string, unknown>
) => {
  const { res } = await post(fetch, '/auth/magic-link', body)
  expect(res.status).toBe(202)
  const to = String(body.email).toLowerCase()
  await expect.poll(() => outbox.last('magic_link', to)).toBeDefined()
  return outbox.last('magic_link', to)!
}

describe('magic link', () => {
  it('logs in once with the link of its email', async () => {
    const { fetch, outbox, events } = await setup()

    const message = await requestLink(fetch, outbox, {
      email: 'Ada@Example.com',
      redirectTo: 'https://app.example.com/notes/1',
    })
    expect(message).toMatchObject({ userId: 'u1', to: 'ada@example.com' })
    expect(message.type === 'magic_link' && message.url).toBe(
      `https://app.example.com/magic-link?token=${message.type === 'magic_link' ? message.token : ''}&redirectTo=https%3A%2F%2Fapp.example.com%2Fnotes%2F1`
    )
    const token = message.type === 'magic_link' ? message.token : ''

    const first = await post(fetch, '/auth/magic-link/verify', { token })
    expect(first.res.status).toBe(200)
    expect(first.body).toMatchObject({ status: 'authenticated', userId: 'u1' })
    expect(decodeJwt(first.body.accessToken)).toMatchObject({
      sub: 'u1',
      amr: ['email'],
    })
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'magic_link.requested',
        'session.created',
        'login.succeeded',
      ])
    )

    const again = await post(fetch, '/auth/magic-link/verify', { token })
    expect(again.res.status).toBe(400)
    expect(again.body.error).toBe('INVALID_TOKEN')
  })

  it('answers the same for an unknown address, and sends nothing', async () => {
    const { fetch, outbox } = await setup()

    const { res, body } = await post(fetch, '/auth/magic-link', {
      email: 'nobody@example.com',
    })

    expect(res.status).toBe(202)
    expect(body).toEqual({ status: 'accepted' })
    expect(outbox.messages).toEqual([])
  })

  it('verifies the address of an unverified account', async () => {
    const { fetch, outbox, dataProvider, events } = await setup({}, [
      { ...ADA, emailVerified: false, status: 'unverified' },
    ])
    const message = await requestLink(fetch, outbox, { email: ADA.email })

    const { body } = await post(fetch, '/auth/magic-link/verify', {
      token: message.type === 'magic_link' && message.token,
    })

    expect(body.status).toBe('authenticated')
    expect(dataProvider.tables.users.get('u1')).toMatchObject({
      emailVerified: true,
      status: 'active',
    })
    expect(events.map((event) => event.type)).toContain('user.email_verified')
  })

  it('creates the account of an unknown address with magicLink.signUp', async () => {
    const { fetch, outbox, dataProvider, events } = await setup({
      magicLink: { signUp: true },
    })
    const message = await requestLink(fetch, outbox, {
      email: 'grace@example.com',
    })
    expect(message.userId).toBeNull()
    expect(
      [...dataProvider.tables.users.values()].some(
        (user) => user.email === 'grace@example.com'
      )
    ).toBe(false)

    const { body } = await post(fetch, '/auth/magic-link/verify', {
      token: message.type === 'magic_link' && message.token,
    })

    expect(body.status).toBe('authenticated')
    expect(dataProvider.tables.users.get(body.userId)).toMatchObject({
      email: 'grace@example.com',
      emailVerified: true,
      passwordHash: null,
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'user.signed_up',
        userId: body.userId,
        method: 'magic_link',
      })
    )
  })

  it('replaces the previous links of an address', async () => {
    const { fetch, outbox } = await setup()
    const first = await requestLink(fetch, outbox, { email: ADA.email })
    await post(fetch, '/auth/magic-link', { email: ADA.email })
    await expect.poll(() => outbox.messages.length).toBe(2)

    const { body } = await post(fetch, '/auth/magic-link/verify', {
      token: first.type === 'magic_link' && first.token,
    })

    expect(body.error).toBe('INVALID_TOKEN')
  })

  it('binds the link to the device that asked for it with PKCE', async () => {
    const { fetch, outbox } = await setup()
    const { verifier, challenge } = await pkcePair()
    const message = await requestLink(fetch, outbox, {
      email: ADA.email,
      codeChallenge: challenge,
    })
    const token = message.type === 'magic_link' && message.token

    const missing = await post(fetch, '/auth/magic-link/verify', { token })
    const wrong = await post(fetch, '/auth/magic-link/verify', {
      token,
      codeVerifier: (await pkcePair()).verifier,
    })
    expect([missing.res.status, missing.body.error]).toEqual([
      400,
      'INVALID_CODE_VERIFIER',
    ])
    expect(wrong.body.error).toBe('INVALID_CODE_VERIFIER')

    const right = await post(fetch, '/auth/magic-link/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(right.body.status).toBe('authenticated')
  })

  it('goes through the account gate', async () => {
    const { fetch, outbox, events } = await setup({}, [
      { ...ADA, status: 'suspended' },
    ])
    const message = await requestLink(fetch, outbox, { email: ADA.email })

    const { res, body } = await post(fetch, '/auth/magic-link/verify', {
      token: message.type === 'magic_link' && message.token,
    })

    expect([res.status, body.error]).toEqual([403, 'ACCOUNT_SUSPENDED'])
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'login.failed',
        method: 'magic_link',
        reason: 'account_suspended',
      })
    )
  })

  it('rejects the link after a password reset', async () => {
    const { auth, fetch, outbox } = await setup()
    const link = await requestLink(fetch, outbox, { email: ADA.email })
    await auth.passwordReset.request({ email: 'ada@example.com' })
    const reset = outbox.last('password_reset')!

    await auth.passwordReset.complete({
      token: reset.type === 'password_reset' ? reset.token : '',
      password: 'a new long password',
    })

    const { body } = await post(fetch, '/auth/magic-link/verify', {
      token: link.type === 'magic_link' && link.token,
    })
    expect(body.error).toBe('INVALID_TOKEN')
  })

  it('sets the cookies in cookie mode', async () => {
    const { fetch, outbox } = await setup({ cookies: { enabled: true } })
    const message = await requestLink(fetch, outbox, { email: ADA.email })

    const { res, body } = await post(fetch, '/auth/magic-link/verify', {
      token: message.type === 'magic_link' && message.token,
      mode: 'cookie',
    })

    expect(body.refreshToken).toBeUndefined()
    expect(Object.keys(cookiesOf(res))).not.toHaveLength(0)
  })

  it('requires messages and links, and validates its options', () => {
    const base = {
      keys,
      issuer: 'https://api.example.com',
      dataProvider: createMemoryDataProvider(),
    }
    expect(() => createAuth({ ...base, magicLink: true })).toThrow(
      'createAuth(): magicLink requires messages'
    )
    expect(() =>
      createAuth({ ...base, magicLink: { ttl: '15m', expire: 1 } as never })
    ).toThrow('createAuth(): unknown option "magicLink.expire".')
  })
})

describe('handoff', () => {
  it('exchanges a code bound to PKCE once for a session', async () => {
    const { auth, fetch, events } = await setup()
    const { verifier, challenge } = await pkcePair()
    const { code } = await auth.handoff.issue({
      userId: 'u1',
      method: 'oauth',
      amr: ['fed'],
      codeChallenge: challenge,
    })

    const wrong = await post(fetch, '/auth/token', {
      code,
      codeVerifier: (await pkcePair()).verifier,
    })
    expect(wrong.body.error).toBe('INVALID_CODE_VERIFIER')

    const { res, body } = await post(fetch, '/auth/token', {
      code,
      codeVerifier: verifier,
    })
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ status: 'authenticated', userId: 'u1' })
    expect(decodeJwt(body.accessToken)).toMatchObject({ amr: ['fed'] })
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'login.succeeded', method: 'oauth' })
    )

    const again = await post(fetch, '/auth/token', {
      code,
      codeVerifier: verifier,
    })
    expect(again.body.error).toBe('INVALID_TOKEN')
  })

  it('requires a code challenge unless handoff.pkce is optional', async () => {
    const strict = await setup()
    await expect(
      strict.auth.handoff.issue({ userId: 'u1', method: 'oauth', amr: [] })
    ).rejects.toMatchObject({ code: 'CODE_CHALLENGE_REQUIRED' })

    const { auth, fetch } = await setup({ handoff: { pkce: 'optional' } })
    const { code } = await auth.handoff.issue({
      userId: 'u1',
      method: 'oauth',
      amr: [],
    })
    const { body } = await post(fetch, '/auth/token', { code })
    expect(body.status).toBe('authenticated')
  })

  it('expires its codes', async () => {
    const { auth, fetch } = await setup({
      handoff: { pkce: 'optional', ttl: '1s' },
    })
    const { code, expiresAt } = await auth.handoff.issue({
      userId: 'u1',
      method: 'oauth',
      amr: [],
    })
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(1000)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(expiresAt.getTime() + 1)

    const { body } = await post(fetch, '/auth/token', { code })
    expect(body.error).toBe('INVALID_TOKEN')
  })

  it('keeps the parallel codes of a user', async () => {
    const { auth, fetch } = await setup({ handoff: { pkce: 'optional' } })
    const issue = () =>
      auth.handoff.issue({ userId: 'u1', method: 'oauth', amr: [] })
    const [first, second] = [await issue(), await issue()]

    for (const { code } of [first, second]) {
      const { body } = await post(fetch, '/auth/token', { code })
      expect(body.status).toBe('authenticated')
    }
  })

  it('rejects with an AuthError in the service, with the answer of beforeSession in the route', async () => {
    const locked = new HttpError(403, 'WORKSPACE_LOCKED', 'Locked')
    const { auth, fetch } = await setup({
      handoff: { pkce: 'optional' },
      beforeSession: () => locked,
    })
    const issue = () =>
      auth.handoff.issue({ userId: 'u1', method: 'oauth', amr: [] })

    await expect(
      auth.handoff.exchange({ code: (await issue()).code })
    ).rejects.toMatchObject({
      name: 'AuthError',
      code: 'SESSION_REJECTED',
      cause: locked,
    })
    const { res, body } = await post(fetch, '/auth/token', {
      code: (await issue()).code,
    })
    expect([res.status, body.error]).toEqual([403, 'WORKSPACE_LOCKED'])
  })
})
