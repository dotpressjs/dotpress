import { describe, expect, it, vi } from 'vitest'
import type { AuthEvent, DataProvider } from '../src/index.js'
import { createAuthApp, postJson } from './support.js'

/**
 * A data provider whose transaction hands out a copy tagged `tx`: the
 * calls made on it are recorded with `inTransaction: true`.
 */
const transactional = (provider: DataProvider) => {
  const calls: { method: string; inTransaction: boolean }[] = []
  const events: AuthEvent[] = []
  const wrap = (inTransaction: boolean): DataProvider => {
    const wrapped = Object.fromEntries(
      Object.entries(provider).map(([method, fn]) => [
        method,
        (...args: unknown[]) => {
          calls.push({ method, inTransaction })
          return (fn as (...a: unknown[]) => unknown)(...args)
        },
      ])
    ) as unknown as DataProvider
    return {
      ...wrapped,
      recordEvent: async (event) => {
        calls.push({ method: 'recordEvent', inTransaction })
        events.push(event)
      },
      transaction: (fn) => fn(wrap(true)),
    }
  }
  return { provider: wrap(false), calls, events }
}

const login = (
  fetch: (path: string, init?: RequestInit) => Promise<Response>,
  password = 'secret'
) =>
  fetch(
    '/auth/login',
    postJson({ username: 'ada', password }, { 'user-agent': 'test-agent' })
  )

describe('events', () => {
  it('records the login and the session in the transaction of the step', async () => {
    const onEvent = vi.fn<(event: AuthEvent) => void>()
    const base = await createAuthApp()
    const tx = transactional(base.store.provider)
    const { fetch } = await createAuthApp({
      settings: { dataProvider: tx.provider, onEvent },
    })

    const res = await login(fetch)
    expect(res.status).toBe(200)

    expect(tx.events.map((event) => event.type)).toEqual([
      'session.created',
      'login.succeeded',
    ])
    const [created, succeeded] = tx.events
    expect(created).toMatchObject({
      userId: 'u1',
      method: 'password',
      meta: { userAgent: 'test-agent', ipAddress: '' },
    })
    expect(succeeded).toMatchObject({
      userId: 'u1',
      sessionId: created!.sessionId,
      method: 'password',
    })
    expect(succeeded!.meta!.requestId).toEqual(res.headers.get('x-request-id'))
    expect(
      tx.calls.filter(({ method }) =>
        ['storeRefreshToken', 'recordEvent'].includes(method)
      )
    ).toEqual([
      { method: 'storeRefreshToken', inTransaction: true },
      { method: 'recordEvent', inTransaction: true },
      { method: 'recordEvent', inTransaction: true },
    ])
    // onEvent after the step, with the same events.
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual(tx.events)
  })

  it('reports failures, rotations, logouts and reuse without secrets', async () => {
    const base = await createAuthApp()
    const tx = transactional(base.store.provider)
    const { fetch } = await createAuthApp({
      settings: { dataProvider: tx.provider },
    })

    expect((await login(fetch, 'wrong')).status).toBe(401)
    const { accessToken, refreshToken } = await (await login(fetch)).json()
    const rotated = await fetch(
      '/auth/refresh',
      postJson({ accessToken, refreshToken })
    )
    expect(rotated.status).toBe(200)
    expect(
      tx.calls.filter(({ method }) =>
        ['storeRefreshToken', 'markRefreshTokenAsUsed'].includes(method)
      )
    ).toEqual([
      { method: 'storeRefreshToken', inTransaction: true },
      { method: 'storeRefreshToken', inTransaction: true },
      { method: 'markRefreshTokenAsUsed', inTransaction: true },
    ])

    // Reused after the interval: the session is revoked.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
    try {
      await fetch('/auth/refresh', postJson({ accessToken, refreshToken }))
    } finally {
      vi.useRealTimers()
    }
    const next = await rotated.json()
    await fetch('/auth/logout', postJson({ refreshToken: next.refreshToken }))

    const types = tx.events.map((event) => event.type)
    expect(types).toEqual([
      'login.failed',
      'session.created',
      'login.succeeded',
      'session.token_reuse_detected',
      'session.revoked',
    ])
    expect(tx.events[0]).toMatchObject({
      userId: 'u1',
      reason: 'invalid_password',
      identifierHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(tx.events[4]).toMatchObject({ reason: 'logout' })

    const serialized = JSON.stringify(tx.events)
    for (const secret of [
      'secret',
      'wrong',
      accessToken,
      refreshToken,
      next.refreshToken,
    ]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('reports a lock once, when a counter crosses its limit', async () => {
    const onEvent = vi.fn<(event: AuthEvent) => void>()
    const { fetch } = await createAuthApp({ settings: { onEvent } })

    for (let index = 0; index < 7; index++) await login(fetch, 'wrong')

    const types = onEvent.mock.calls.map(([event]) => event.type)
    expect(types.filter((type) => type === 'login.locked')).toHaveLength(1)
    expect(
      onEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === 'login.failed')
        .map((event) => event.type === 'login.failed' && event.reason)
    ).toEqual([
      'invalid_password',
      'invalid_password',
      'invalid_password',
      'invalid_password',
      'invalid_password',
      'locked',
      'locked',
    ])
  })

  it('reports revokeUserSessions() and generateTokensForUser()', async () => {
    const onEvent = vi.fn<(event: AuthEvent) => void>()
    const { auth } = await createAuthApp({ settings: { onEvent } })

    await auth.generateTokensForUser({ userId: 'u2' })
    await auth.revokeUserSessions('u2')

    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({
        type: 'session.created',
        userId: 'u2',
        method: 'token',
      }),
      expect.objectContaining({
        type: 'session.revoked_all',
        userId: 'u2',
        reason: 'revoked',
      }),
    ])
    expect(onEvent.mock.calls[0]![0]).not.toHaveProperty('meta')
  })

  it('ignores the errors of onEvent, and fails the step on recordEvent errors', async () => {
    const failing = await createAuthApp({
      settings: {
        onEvent: () => {
          throw new Error('metrics down')
        },
      },
    })
    expect((await login(failing.fetch)).status).toBe(200)

    const base = await createAuthApp()
    const { fetch } = await createAuthApp({
      settings: {
        dataProvider: {
          ...base.store.provider,
          recordEvent: async () => {
            throw new Error('audit down')
          },
        },
      },
    })
    expect((await login(fetch)).status).toBe(500)
  })
})
