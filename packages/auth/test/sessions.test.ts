import { createRouter } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  forbidImpersonation,
  requireAuth,
  requireAuthMethod,
  requireMfa,
  requireRecentAuth,
  type AuthEvent,
  type AuthOptions,
} from '../src/index.js'
import {
  createMemoryDataProvider,
  type MemoryDataProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import type { DataProvider, SessionOptions } from '../src/types.js'
import { keys, plainHasher, postJson } from './support.js'

const USERS: MemoryUser[] = [
  { id: 'u1', username: 'ada', passwordHash: 'plain:secret', role: 'admin' },
  { id: 'u2', username: 'linus', passwordHash: 'plain:secret', role: 'user' },
  { id: 'u3', username: 'grace', passwordHash: 'plain:secret' },
]

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

/** An app over the memory data provider, with guarded routes. */
const setup = async <Provider extends DataProvider = MemoryDataProvider>(
  settings: Partial<AuthOptions> = {},
  dataProvider: Provider = createMemoryDataProvider({
    users: USERS,
  }) as DataProvider as Provider
) => {
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    ...settings,
  })
  const router = createRouter()
  router.defineRoute({
    path: '/whoami',
    middlewares: [requireAuth],
    handler: ({ auth: session }) => ({
      method: session.method,
      amr: session.amr,
      actor: session.actor ?? null,
      hasRecord: session.session !== undefined,
    }),
  })
  router.defineRoute({
    path: '/recent',
    middlewares: [requireAuth, requireRecentAuth({ maxAge: '5m' })],
    handler: () => ({ ok: true }),
  })
  router.defineRoute({
    path: '/mfa',
    middlewares: [requireAuth, requireMfa({ maxAge: '1h' })],
    handler: () => ({ ok: true }),
  })
  router.defineRoute({
    path: '/password-only',
    middlewares: [requireAuth, requireAuthMethod('password')],
    handler: () => ({ ok: true }),
  })
  router.defineRoute({
    method: 'delete',
    path: '/account',
    middlewares: [requireAuth, forbidImpersonation],
    handler: () => ({ ok: true }),
  })
  const { fetch } = await createTestApp({
    routers: [router],
    plugins: [authPlugin(auth)],
  })
  return { auth, fetch: fetch as Fetch, dataProvider, events }
}

const login = async (fetch: Fetch, username = 'ada', password = 'secret') => {
  const res = await fetch(
    '/auth/login',
    postJson({ username, password }, { 'user-agent': 'Firefox' })
  )
  return { res, body: await res.json() }
}

const bearer = (accessToken: string) => ({
  headers: { authorization: `Bearer ${accessToken}` },
})

afterEach(() => {
  vi.useRealTimers()
})

describe('session claims', () => {
  it('writes the method and amr of the session, kept by its rotations', async () => {
    const { fetch } = await setup()
    const { body } = await login(fetch)

    expect(decodeJwt(body.accessToken)).toMatchObject({
      auth_method: 'password',
      amr: ['pwd'],
    })
    const whoami = await fetch('/whoami', bearer(body.accessToken))
    expect(await whoami.json()).toEqual({
      method: 'password',
      amr: ['pwd'],
      actor: null,
      hasRecord: true,
    })

    const rotated = await (await fetch('/auth/refresh', postJson(body))).json()
    expect(decodeJwt(rotated.accessToken)).toMatchObject({
      auth_method: 'password',
      amr: ['pwd'],
      sid: decodeJwt(body.accessToken).sid,
    })
  })

  it('starts sessions of generateTokensForUser() with their method', async () => {
    const { auth } = await setup()

    const issued = await auth.generateTokensForUser({ userId: 'u1' })
    expect(issued.sessionId).toBe(decodeJwt(issued.accessToken).sid)
    expect(decodeJwt(issued.accessToken)).toMatchObject({
      auth_method: 'token',
      amr: [],
    })

    const magic = await auth.generateTokensForUser({
      userId: 'u1',
      method: 'magic_link',
      amr: ['email'],
    })
    expect(await auth.verifyAccessToken(magic.accessToken)).toMatchObject({
      method: 'magic_link',
      amr: ['email'],
    })
  })

  it('adds the claims of the claims setting at each issuance', async () => {
    const claims = vi.fn(({ session }: { session: { method: string } }) => ({
      tid: `tenant-of-${session.method}`,
    }))
    const { fetch } = await setup({ claims })
    const { body } = await login(fetch)
    const rotated = await (await fetch('/auth/refresh', postJson(body))).json()

    expect(decodeJwt(body.accessToken).tid).toBe('tenant-of-password')
    expect(decodeJwt(rotated.accessToken).tid).toBe('tenant-of-password')
    expect(claims).toHaveBeenCalledTimes(2)
    expect(claims).toHaveBeenLastCalledWith({
      userId: 'u1',
      clientId: undefined,
      method: 'password',
      session: expect.objectContaining({ method: 'password', amr: ['pwd'] }),
    })
  })

  it('rejects reserved claims at issuance', async () => {
    const { auth } = await setup({ claims: () => ({ sub: 'u2', amr: [] }) })

    await expect(auth.generateTokensForUser({ userId: 'u1' })).rejects.toThrow(
      new TypeError('claims(): "sub", "amr" are reserved claims.')
    )
  })

  it('keeps the lifetimes of session.resolve() on every rotation', async () => {
    const resolve = vi.fn((): SessionOptions => ({ absoluteTimeout: '1h' }))
    const { auth } = await setup({ session: { resolve } })

    const issued = await auth.generateTokensForUser({ userId: 'u1' })
    expect(resolve).toHaveBeenCalledWith({
      userId: 'u1',
      clientId: undefined,
      method: 'token',
    })
    const end = issued.sessionExpiresAt!.getTime()
    expect(end - Date.now()).toBeGreaterThan(3590_000)
    expect(end - Date.now()).toBeLessThanOrEqual(3600_000)

    const rotated = await auth.refreshTokens(issued)
    expect(rotated.sessionExpiresAt?.getTime()).toBe(end)
    expect(resolve).toHaveBeenCalledTimes(1)

    vi.useFakeTimers({ toFake: ['Date'], now: end + 1000 })
    await expect(auth.refreshTokens(rotated)).rejects.toMatchObject({
      code: 'EXPIRED_REFRESH_TOKEN',
    })
  })
})

describe('the sessions store', () => {
  it('records the session at login, and checks it on every request', async () => {
    const { fetch, dataProvider, auth } = await setup()
    const { body } = await login(fetch)
    const { sid } = decodeJwt(body.accessToken) as { sid: string }

    expect(dataProvider.tables.sessions.get(sid)).toMatchObject({
      userId: 'u1',
      method: 'password',
      amr: ['pwd'],
      userAgent: 'Firefox',
      revokedAt: undefined,
    })

    await auth.sessions.revoke(sid)
    const res = await fetch('/whoami', bearer(body.accessToken))
    expect(res.status).toBe(401)
    expect(dataProvider.tables.sessions.get(sid)).toMatchObject({
      revokedReason: 'admin',
    })
  })

  it('writes lastActiveAt at most once per touchInterval', async () => {
    const { fetch, dataProvider } = await setup({
      session: { touchInterval: '1m' },
    })
    const update = vi.spyOn(dataProvider.sessions, 'update')
    const { body } = await login(fetch)

    await fetch('/whoami', bearer(body.accessToken))
    expect(update).not.toHaveBeenCalled()

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
    await fetch('/whoami', bearer(body.accessToken))
    await fetch('/whoami', bearer(body.accessToken))
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      lastActiveAt: new Date(Date.now()),
    })
  })

  it('accepts sessions without record, checked by isSessionRevoked()', async () => {
    const dataProvider = createMemoryDataProvider({ users: USERS })
    const { auth } = await setup({}, dataProvider)
    const issued = await auth.generateTokensForUser({ userId: 'u1' })
    dataProvider.tables.sessions.clear()

    await expect(
      auth.verifyAccessToken(issued.accessToken)
    ).resolves.toMatchObject({ userId: 'u1', session: undefined })
    await dataProvider.revokeSessionTokens(issued.sessionId)
    await expect(
      auth.verifyAccessToken(issued.accessToken)
    ).rejects.toMatchObject({ code: 'SESSION_REVOKED' })
  })

  it('lists, revokes one, and revokes the others', async () => {
    const { fetch, events } = await setup({
      session: { revokeOthersRequiresRecentAuth: false },
    })
    const first = (await login(fetch)).body
    const second = (await login(fetch)).body
    const third = (await login(fetch)).body
    await login(fetch, 'linus')

    const list = await (
      await fetch('/auth/sessions', bearer(third.accessToken))
    ).json()
    expect(
      list.map((session: { current: boolean }) => session.current)
    ).toEqual([true, false, false])
    expect(list[0]).toMatchObject({
      method: 'password',
      amr: ['pwd'],
      userAgent: 'Firefox',
      impersonated: false,
    })

    const { sid: firstId } = decodeJwt(first.accessToken) as { sid: string }
    const deleted = await fetch(`/auth/sessions/${firstId}`, {
      method: 'DELETE',
      ...bearer(third.accessToken),
    })
    expect(await deleted.json()).toEqual({ success: true })
    expect((await fetch('/whoami', bearer(first.accessToken))).status).toBe(401)

    await fetch('/auth/sessions/revoke-others', {
      method: 'POST',
      ...bearer(third.accessToken),
    })
    expect((await fetch('/whoami', bearer(second.accessToken))).status).toBe(
      401
    )
    expect((await fetch('/whoami', bearer(third.accessToken))).status).toBe(200)
    // The refresh token of a revoked session no longer works.
    expect((await fetch('/auth/refresh', postJson(second))).status).toBe(401)

    expect(
      events
        .filter((event) => event.type.startsWith('session.revoked'))
        .map((event) => [event.type, 'reason' in event && event.reason])
    ).toEqual([
      ['session.revoked', 'user_revoked'],
      ['session.revoked_all', 'revoked_others'],
    ])
    expect(events.at(-1)).toMatchObject({
      count: 1,
      exceptSessionId: decodeJwt(third.accessToken).sid,
    })
  })

  it('hides the sessions of other users', async () => {
    const { fetch } = await setup()
    const ada = (await login(fetch)).body
    const linus = (await login(fetch, 'linus')).body
    const { sid } = decodeJwt(linus.accessToken) as { sid: string }

    const res = await fetch(`/auth/sessions/${sid}`, {
      method: 'DELETE',
      ...bearer(ada.accessToken),
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'SESSION_NOT_FOUND' })
    expect((await fetch('/whoami', bearer(linus.accessToken))).status).toBe(200)
  })

  it('requires a recent authentication to revoke the other sessions', async () => {
    const { fetch } = await setup()
    const { body } = await login(fetch)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 })
    const res = await fetch('/auth/sessions/revoke-others', {
      method: 'POST',
      ...bearer(body.accessToken),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: 'REAUTHENTICATION_REQUIRED',
      data: { maxAgeSeconds: 600, methods: ['password'] },
    })
  })

  it('records the revocation reasons of the existing flows', async () => {
    const { fetch, dataProvider, auth } = await setup()
    const reason = (accessToken: string) =>
      dataProvider.tables.sessions.get(decodeJwt(accessToken).sid as string)
        ?.revokedReason

    const loggedOut = (await login(fetch)).body
    await fetch(
      '/auth/logout',
      postJson({ refreshToken: loggedOut.refreshToken })
    )
    expect(reason(loggedOut.accessToken)).toBe('logout')

    const reused = (await login(fetch)).body
    await fetch('/auth/refresh', postJson(reused))
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
    await fetch('/auth/refresh', postJson(reused))
    expect(reason(reused.accessToken)).toBe('token_reuse')
    vi.useRealTimers()

    const everywhere = (await login(fetch)).body
    await fetch(
      '/auth/logout',
      postJson({ refreshToken: everywhere.refreshToken, scope: 'all' })
    )
    expect(reason(everywhere.accessToken)).toBe('logout_all')

    const deleted = (await login(fetch)).body
    dataProvider.tables.users.delete('u1')
    await fetch('/auth/refresh', postJson(deleted))
    expect(reason(deleted.accessToken)).toBe('account_disabled')

    const issued = await auth.generateTokensForUser({ userId: 'u2' })
    await auth.revokeUserSessions('u2')
    expect(reason(issued.accessToken)).toBe('admin')
  })

  it('marks a recent authentication, accepted by requireRecentAuth() and requireMfa()', async () => {
    const { fetch, auth } = await setup()
    const { body } = await login(fetch)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 60_000 })

    expect((await fetch('/recent', bearer(body.accessToken))).status).toBe(403)
    const mfa = await fetch('/mfa', bearer(body.accessToken))
    expect(mfa.status).toBe(403)
    expect(await mfa.json()).toMatchObject({
      error: 'MFA_REQUIRED',
      data: { maxAgeSeconds: 3600 },
    })

    await auth.sessions.markReauthenticated(
      decodeJwt(body.accessToken).sid as string,
      {
        amr: ['otp', 'mfa'],
      }
    )
    expect((await fetch('/recent', bearer(body.accessToken))).status).toBe(200)
    expect((await fetch('/mfa', bearer(body.accessToken))).status).toBe(200)
    expect(
      await (await fetch('/whoami', bearer(body.accessToken))).json()
    ).toMatchObject({
      amr: ['pwd'],
    })
  })

  it('needs the store for the operations on records', async () => {
    const { auth } = await setup({}, createStoreless())

    await expect(auth.sessions.list('u1')).rejects.toThrow(
      'auth.sessions.list() needs the sessions store (dataProvider.sessions).'
    )
    await expect(
      auth.sessions.revokeAll('u1', 'admin', { exceptSessionId: 's1' })
    ).rejects.toThrow(
      'Keeping a session while revoking the others needs dataProvider.sessions.'
    )
  })

  it('checks the methods of the store', () => {
    const dataProvider = createMemoryDataProvider()
    expect(() =>
      createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: {
          ...dataProvider,
          sessions: { create: dataProvider.sessions.create } as never,
        },
      })
    ).toThrow(
      'createAuth(): the sessions store requires dataProvider.sessions.find(), dataProvider.sessions.listByUser(), dataProvider.sessions.update(), dataProvider.sessions.revoke(), dataProvider.sessions.revokeByUser().'
    )
  })
})

/** The memory data provider without its stores. */
function createStoreless(): DataProvider {
  const provider: Partial<MemoryDataProvider> = createMemoryDataProvider({
    users: USERS,
  })
  delete provider.sessions
  delete provider.users
  return provider as DataProvider
}

describe('impersonation', () => {
  it('issues tokens with the act claim, ending after their timeout', async () => {
    const { auth, fetch, events } = await setup()

    const tokens = await auth.sessions.impersonate({
      actorId: 'u1',
      userId: 'u2',
      absoluteTimeout: '15m',
    })
    expect(decodeJwt(tokens.accessToken)).toMatchObject({
      sub: 'u2',
      act: { sub: 'u1' },
      auth_method: 'impersonation',
    })
    expect(
      await (await fetch('/whoami', bearer(tokens.accessToken))).json()
    ).toEqual({
      method: 'impersonation',
      amr: [],
      actor: { userId: 'u1' },
      hasRecord: true,
    })
    const forbidden = await fetch('/account', {
      method: 'DELETE',
      ...bearer(tokens.accessToken),
    })
    expect(forbidden.status).toBe(403)
    expect(await forbidden.json()).toMatchObject({
      error: 'IMPERSONATION_FORBIDDEN',
    })
    expect(
      (await fetch('/password-only', bearer(tokens.accessToken))).status
    ).toBe(403)
    expect(
      events.find((event) => event.type === 'session.created')
    ).toMatchObject({
      actorId: 'u1',
      method: 'impersonation',
    })

    const rotated = await auth.refreshTokens(tokens)
    expect(rotated.sessionExpiresAt).toEqual(tokens.sessionExpiresAt)
    vi.useFakeTimers({
      toFake: ['Date'],
      now: tokens.sessionExpiresAt!.getTime() + 1000,
    })
    await expect(auth.refreshTokens(rotated)).rejects.toMatchObject({
      code: 'EXPIRED_REFRESH_TOKEN',
    })
  })

  it('ends an impersonation', async () => {
    const { auth, dataProvider } = await setup()
    const tokens = await auth.sessions.impersonate({
      actorId: 'u1',
      userId: 'u2',
      absoluteTimeout: 900,
    })

    await auth.sessions.endImpersonation(tokens.sessionId)

    expect(dataProvider.tables.sessions.get(tokens.sessionId)).toMatchObject({
      revokedReason: 'impersonation_ended',
    })
    await expect(
      auth.verifyAccessToken(tokens.accessToken)
    ).rejects.toMatchObject({
      code: 'SESSION_REVOKED',
    })
  })
})

describe('account gate', () => {
  it.each([
    ['suspended', 'ACCOUNT_SUSPENDED', 'account_suspended'],
    ['disabled', 'ACCOUNT_DISABLED', 'account_disabled'],
  ] as const)(
    'rejects a %s account after a valid password only',
    async (status, code, reason) => {
      const onLoginFailed = vi.fn()
      const users = USERS.map((user) =>
        user.id === 'u1' ? { ...user, status } : user
      )
      const { fetch, events } = await setup(
        { onLoginFailed },
        createMemoryDataProvider({ users })
      )

      // A wrong password does not reveal the state of the account.
      const wrong = await login(fetch, 'ada', 'wrong')
      expect(wrong.res.status).toBe(401)
      expect(wrong.body).toMatchObject({ error: 'INVALID_LOGIN' })

      const { res, body } = await login(fetch)
      expect(res.status).toBe(403)
      expect(body).toMatchObject({ error: code })
      expect(onLoginFailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ errorType: reason })
      )
      expect(events.at(-1)).toMatchObject({
        type: 'login.failed',
        userId: 'u1',
        reason,
      })
      expect(events.some((event) => event.type === 'session.created')).toBe(
        false
      )
    }
  )

  it('reads the status of findUserIdentifiers() without users.findAccount()', async () => {
    const provider = createStoreless()
    const findUserIdentifiers = provider.findUserIdentifiers
    const { fetch } = await setup(
      {},
      {
        ...provider,
        findUserIdentifiers: async (username: string) => {
          const user = await findUserIdentifiers(username)
          return user && { ...user, status: 'disabled' as const }
        },
      }
    )

    expect((await login(fetch)).body).toMatchObject({
      error: 'ACCOUNT_DISABLED',
    })
  })

  it('calls users.findAccount() after the password only', async () => {
    const dataProvider = createMemoryDataProvider({ users: USERS })
    const findAccount = vi.spyOn(dataProvider.users, 'findAccount')
    const { fetch } = await setup({}, dataProvider)

    await login(fetch, 'ada', 'wrong')
    await login(fetch, 'nobody', 'secret')
    expect(findAccount).not.toHaveBeenCalled()

    await login(fetch)
    expect(findAccount).toHaveBeenCalledWith('u1')
  })

  it('lets beforeSession reject the session', async () => {
    const beforeSession = vi.fn(({ userId }: { userId: string }) =>
      userId === 'u1' ? { reject: 'OUTSIDE_WORKING_HOURS' } : undefined
    )
    const { fetch } = await setup({ beforeSession })

    const { res, body } = await login(fetch)
    expect(res.status).toBe(403)
    expect(body).toMatchObject({
      error: 'SESSION_REJECTED',
      data: { reason: 'OUTSIDE_WORKING_HOURS' },
    })
    expect(beforeSession).toHaveBeenCalledWith({
      userId: 'u1',
      method: 'password',
      amr: ['pwd'],
      clientId: undefined,
      account: expect.objectContaining({ userId: 'u1', status: 'active' }),
      meta: expect.objectContaining({ userAgent: 'Firefox' }),
    })
    expect((await login(fetch, 'linus')).res.status).toBe(200)
  })
})

describe('guards', () => {
  it('require an authenticated user', async () => {
    const { fetch } = await setup()
    for (const path of ['/recent', '/mfa', '/password-only']) {
      expect((await fetch(path)).status).toBe(401)
    }
    expect((await fetch('/account', { method: 'DELETE' })).status).toBe(401)
  })

  it('accept a fresh password session, and reject other methods', async () => {
    const { fetch, auth } = await setup()
    const { body } = await login(fetch)
    expect((await fetch('/recent', bearer(body.accessToken))).status).toBe(200)
    expect(
      (await fetch('/password-only', bearer(body.accessToken))).status
    ).toBe(200)

    const token = await auth.generateTokensForUser({ userId: 'u1' })
    expect(
      (await fetch('/password-only', bearer(token.accessToken))).status
    ).toBe(403)
    // A session that started with MFA.
    const strong = await auth.generateTokensForUser({
      userId: 'u1',
      method: 'passkey',
      amr: ['hwk', 'user', 'mfa'],
    })
    expect((await fetch('/mfa', bearer(strong.accessToken))).status).toBe(200)
  })

  it('reject invalid settings', () => {
    expect(() => requireRecentAuth({ maxAge: 'soon' as never })).toThrow(
      'requireRecentAuth(): maxAge'
    )
    expect(() =>
      (requireAuthMethod as (...methods: string[]) => unknown)()
    ).toThrow('requireAuthMethod(): expected at least one method.')
  })
})
