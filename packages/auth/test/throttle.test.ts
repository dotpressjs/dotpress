import {
  createMemoryRateLimitStore,
  forbiddenError,
  type RateLimitStore,
} from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  createBcryptHasher,
  type AuthOptions,
} from '../src/index.js'
import {
  createStore,
  keys,
  postJson,
  TEST_HASH_ROUNDS,
  TEST_PASSWORD,
} from './support.js'

/** Apps sharing one auth service (and its rate limit store), per IP address. */
const setup = async (settings: Partial<AuthOptions> = {}) => {
  const store = createStore()
  const auth = createAuth({
    keys,
    dataProvider: store.provider,
    issuer: 'https://api.example.com',
    password: TEST_PASSWORD,
    ...settings,
  })
  const from = async (ip: string) =>
    (
      await createTestApp({
        routers: [],
        plugins: [authPlugin(auth)],
        adapter: { ip },
      })
    ).fetch
  return { auth, from }
}

type Fetch = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['from']>>

const attempt = (fetch: Fetch, username = 'ada', password = 'wrong') =>
  fetch('/auth/login', postJson({ username, password }))

const statuses = async (fetch: Fetch, count: number, username = 'ada') => {
  const result: number[] = []
  for (let index = 0; index < count; index++) {
    result.push((await attempt(fetch, username)).status)
  }
  return result
}

describe('login rate limits', () => {
  it('blocks a client after 5 failed logins per minute', async () => {
    const onLoginFailed = vi.fn(async () => {})
    const { from } = await setup({ onLoginFailed })
    const fetch = await from('203.0.113.1')

    expect(await statuses(fetch, 5)).toEqual([401, 401, 401, 401, 401])

    const blocked = await attempt(fetch, 'ada', 'secret')
    expect(blocked.status).toBe(429)
    const retryAfter = Number(blocked.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThan(50)
    expect(retryAfter).toBeLessThanOrEqual(60)
    expect(await blocked.json()).toMatchObject({
      error: 'TOO_MANY_LOGIN_ATTEMPTS',
      data: { retryAfterSeconds: retryAfter },
    })
    expect(onLoginFailed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        username: 'ada',
        errorType: 'too_many_attempts',
        ipAddress: '203.0.113.1',
      })
    )

    // Other clients and other accounts are not blocked.
    expect(
      (await attempt(await from('203.0.113.2'), 'ada', 'secret')).status
    ).toBe(200)
    expect((await attempt(fetch, 'linus', 'secret')).status).toBe(200)
  })

  it('treats unknown usernames like existing ones', async () => {
    const { from } = await setup()
    const fetch = await from('203.0.113.1')

    expect(await statuses(fetch, 6, 'grace')).toEqual(
      await statuses(await from('203.0.113.2'), 6)
    )
  })

  it('normalizes the username', async () => {
    const { from } = await setup()
    const fetch = await from('203.0.113.1')

    await statuses(fetch, 5, 'ada')
    expect((await attempt(fetch, ' ADA ')).status).toBe(429)
  })

  it('clears the counter of the client on success', async () => {
    const { from } = await setup()
    const fetch = await from('203.0.113.1')

    await statuses(fetch, 4)
    expect((await attempt(fetch, 'ada', 'secret')).status).toBe(200)
    expect(await statuses(fetch, 5)).toEqual([401, 401, 401, 401, 401])
  })

  it('limits the failed logins of an account from every IP address', async () => {
    const { from } = await setup({
      rateLimits: {
        login: { usernameAndIp: false, username: { max: 3, window: 3600 } },
      },
    })

    for (let index = 0; index < 3; index++) {
      expect((await attempt(await from(`203.0.113.${index + 1}`))).status).toBe(
        401
      )
    }
    const blocked = await attempt(await from('198.51.100.1'), 'ada', 'secret')
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(3500)
  })

  it('counts parallel attempts', async () => {
    const { from } = await setup()
    const fetch = await from('203.0.113.1')

    const results = await Promise.all(
      Array.from({ length: 20 }, () => attempt(fetch))
    )

    expect(results.filter((res) => res.status !== 429)).toHaveLength(5)
  })

  it('can be disabled', async () => {
    const { from } = await setup({ rateLimits: false })
    const fetch = await from('203.0.113.1')

    expect(await statuses(fetch, 10)).not.toContain(429)
  })

  it('uses the configured store, with hashed keys', async () => {
    const memory = createMemoryRateLimitStore()
    const store: RateLimitStore = {
      increment: vi.fn(memory.increment),
      reset: vi.fn(memory.reset),
    }
    const { from } = await setup({ rateLimits: { store } })
    const fetch = await from('203.0.113.1')

    await attempt(fetch, 'ada', 'secret')

    const keysUsed = vi.mocked(store.increment).mock.calls.map(([key]) => key)
    expect(keysUsed).toEqual([
      expect.stringMatching(/^dotpress:login:username-ip:60:[0-9a-f]{64}$/),
      expect.stringMatching(/^dotpress:login:username:3600:[0-9a-f]{64}$/),
    ])
    expect(
      vi.mocked(store.increment).mock.calls.map(([, window]) => window)
    ).toEqual([60, 3600])
    // Only the counter of the client is cleared by a successful login.
    expect(vi.mocked(store.reset).mock.calls).toEqual([[keysUsed[0]]])
  })

  it('applies several windows to a key', async () => {
    const { from } = await setup({
      rateLimits: {
        login: {
          usernameAndIp: false,
          username: false,
          ip: [
            { max: 3, window: '1m' },
            { max: 4, window: '1h' },
          ],
        },
      },
    })
    const fetch = await from('203.0.113.1')

    // One client trying several accounts: the IP address is counted.
    const results: number[] = []
    for (const username of ['ada', 'linus', 'grace', 'alan']) {
      results.push((await attempt(fetch, username)).status)
    }
    expect(results).toEqual([401, 401, 401, 429])
    // Another client is not blocked; local requests, without client
    // address, share one counter.
    expect((await attempt(await from('203.0.113.2'))).status).toBe(401)
    expect(await statuses(await from('127.0.0.1'), 6)).toEqual([
      401, 401, 401, 429, 429, 429,
    ])
  })

  it('counts the failures only, with count: "failures"', async () => {
    const { from } = await setup({
      rateLimits: {
        login: {
          usernameAndIp: false,
          username: { max: 3, window: '15m', count: 'failures' },
        },
      },
    })
    const fetch = await from('203.0.113.1')

    // Successful users never consume the limit.
    for (let index = 0; index < 5; index++) {
      expect((await attempt(fetch, 'ada', 'secret')).status).toBe(200)
    }
    expect(await statuses(fetch, 4)).toEqual([401, 401, 401, 429])
    const blocked = await attempt(fetch, 'ada', 'secret')
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(800)
  })

  it('names the replaced loginThrottle option', async () => {
    await expect(setup({ loginThrottle: false } as never)).rejects.toThrow(
      new TypeError(
        'createAuth(): loginThrottle is replaced by rateLimits: { store, login }.'
      )
    )
  })

  it.each([
    [
      { login: { usernameAndIp: { max: 0, window: 60 } } },
      'rateLimits.login.usernameAndIp.max must be a positive integer',
    ],
    [
      { login: { username: { max: 5, window: -1 } } },
      'rateLimits.login.username.window must be a number of seconds',
    ],
    [
      { login: { ip: [] } },
      'rateLimits.login.ip must be a limit, a non-empty list of limits, or false',
    ],
    [
      { login: { ip: [{ max: 1, window: 60, count: 'errors' }] } },
      'rateLimits.login.ip[0].count must be "attempts" or "failures"',
    ],
    [{ login: { signUp: false } }, 'unknown option "rateLimits.login.signUp"'],
    [
      { store: {} as RateLimitStore },
      'rateLimits.store must have increment() and reset() methods',
    ],
    [
      {
        store: { increment: async () => ({}), reset: async () => {} },
        login: { username: { max: 3, window: 60, count: 'failures' } },
      },
      'limits with count: "failures" need a store with a peek() method',
    ],
  ])('rejects invalid settings (%o)', async (rateLimits, message) => {
    await expect(setup({ rateLimits } as never)).rejects.toThrow(message)
  })
})

describe('beforeLogin', () => {
  it('can reject an attempt before the password is checked', async () => {
    const beforeLogin = vi.fn(({ ipAddress }: { ipAddress: string }) =>
      ipAddress === '198.51.100.1' ? forbiddenError('LOGIN_BLOCKED') : undefined
    )
    const hasher = createBcryptHasher({ rounds: TEST_HASH_ROUNDS })
    const verifyPassword = vi.spyOn(hasher, 'verify')
    const { from } = await setup({ beforeLogin, password: { hasher } })

    const blocked = await attempt(await from('198.51.100.1'), 'ada', 'secret')
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({ message: 'LOGIN_BLOCKED' })
    expect(verifyPassword).not.toHaveBeenCalled()
    expect(beforeLogin).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'ada',
        clientId: '',
        ipAddress: '198.51.100.1',
        req: expect.objectContaining({ method: 'POST' }),
      })
    )

    expect(
      (await attempt(await from('203.0.113.1'), 'ada', 'secret')).status
    ).toBe(200)
  })

  it('is not called for throttled attempts', async () => {
    const beforeLogin = vi.fn(async () => undefined)
    const { from } = await setup({ beforeLogin })
    const fetch = await from('203.0.113.1')

    await statuses(fetch, 6)

    expect(beforeLogin).toHaveBeenCalledTimes(5)
  })
})
