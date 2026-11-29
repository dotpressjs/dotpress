import { beforeEach, describe, expect, it } from 'vitest'
import type { DataProvider, NewRefreshToken, NewSession } from '../types.js'

export interface DescribeDataProviderOptions {
  /** Name of the suite. Defaults to `DataProvider conformance`. */
  name?: string
  /** The data provider under test, over the real database. */
  create: () => DataProvider | Promise<DataProvider>
  /** Empties the tables of the auth service, before each test. */
  reset?: () => void | Promise<void>
}

const OPTIONS = [
  'name',
  'create',
  'reset',
] satisfies (keyof DescribeDataProviderOptions)[]

const DAY = 24 * 60 * 60 * 1000

const newToken = (
  overrides: Partial<NewRefreshToken> = {}
): NewRefreshToken => {
  const id = crypto.randomUUID()
  return {
    tokenHash: `hash-${id}`,
    userId: 'conformance-user',
    accessTokenId: `jti-${id}`,
    sessionId: `sid-${id}`,
    expiresAt: new Date(Date.now() + DAY),
    ...overrides,
  }
}

/**
 * A Vitest suite asserting the contract of a data provider: refresh token
 * storage, single use, revocation, and `isSessionRevoked()`, the
 * `sessions` store, `transaction()` and `recordEvent()` when defined. Run
 * it against the real database, in a test file of the app.
 *
 * @example
 * describeDataProvider({
 *   create: () => createDataProvider(db),
 *   reset: () => db.deleteFrom('refresh_tokens').execute(),
 * })
 */
export const describeDataProvider = (options: DescribeDataProviderOptions) => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(
      'describeDataProvider(): expected an object of options.'
    )
  }
  for (const key of Object.keys(options)) {
    if (!(OPTIONS as string[]).includes(key)) {
      throw new TypeError(`describeDataProvider(): unknown option "${key}".`)
    }
  }
  if (typeof options.create !== 'function') {
    throw new TypeError('describeDataProvider(): create must be a function.')
  }

  describe(options.name ?? 'DataProvider conformance', () => {
    let provider: DataProvider

    beforeEach(async () => {
      await options.reset?.()
      provider = await options.create()
    })

    describe('refresh tokens', () => {
      it('stores a token and finds it by hash, unused and active', async () => {
        const token = newToken()
        await provider.storeRefreshToken(token)

        const stored = await provider.findRefreshToken(token.tokenHash)
        expect(stored).toMatchObject({
          userId: token.userId,
          accessTokenId: token.accessTokenId,
          sessionId: token.sessionId,
          isUsed: false,
        })
        expect(stored?.expiresAt.getTime()).toBe(token.expiresAt.getTime())
        expect(stored?.usedAt ?? null).toBeNull()
        expect(stored?.revokedAt ?? null).toBeNull()
      })

      it('returns undefined for an unknown hash', async () => {
        expect(await provider.findRefreshToken('unknown')).toBeUndefined()
      })

      it('marks a token as used, with its use date', async () => {
        const token = newToken()
        await provider.storeRefreshToken(token)
        const usedAt = new Date()

        await provider.markRefreshTokenAsUsed(token.tokenHash, usedAt)

        const stored = await provider.findRefreshToken(token.tokenHash)
        expect(stored?.isUsed).toBe(true)
        expect(stored?.usedAt?.getTime()).toBe(usedAt.getTime())
      })

      it('revokes the tokens of one session only', async () => {
        const first = newToken({ sessionId: 'session-a' })
        const rotated = newToken({ sessionId: 'session-a' })
        const other = newToken({ sessionId: 'session-b' })
        for (const token of [first, rotated, other]) {
          await provider.storeRefreshToken(token)
        }

        await provider.revokeSessionTokens('session-a')

        for (const token of [first, rotated]) {
          expect(
            (await provider.findRefreshToken(token.tokenHash))?.revokedAt
          ).toBeInstanceOf(Date)
        }
        expect(
          (await provider.findRefreshToken(other.tokenHash))?.revokedAt ?? null
        ).toBeNull()
      })

      it('revokes every token of a user only', async () => {
        const mine = [newToken(), newToken()]
        const theirs = newToken({ userId: 'conformance-other' })
        for (const token of [...mine, theirs]) {
          await provider.storeRefreshToken(token)
        }

        await provider.revokeUserTokens('conformance-user')

        for (const token of mine) {
          expect(
            (await provider.findRefreshToken(token.tokenHash))?.revokedAt
          ).toBeInstanceOf(Date)
        }
        expect(
          (await provider.findRefreshToken(theirs.tokenHash))?.revokedAt ?? null
        ).toBeNull()
      })

      it('reports a revoked session, when isSessionRevoked() is defined', async () => {
        if (!provider.isSessionRevoked) return
        const token = newToken({ sessionId: 'session-c' })
        await provider.storeRefreshToken(token)

        expect(await provider.isSessionRevoked('session-c')).toBe(false)
        await provider.revokeSessionTokens('session-c')
        expect(await provider.isSessionRevoked('session-c')).toBe(true)
      })
    })

    describe('sessions store, when defined', () => {
      const newSession = (overrides: Partial<NewSession> = {}): NewSession => {
        const now = new Date()
        return {
          id: `sid-${crypto.randomUUID()}`,
          userId: 'conformance-user',
          clientId: undefined,
          method: 'password',
          amr: ['pwd'],
          createdAt: now,
          lastActiveAt: now,
          expiresAt: undefined,
          mfaVerifiedAt: undefined,
          actor: undefined,
          ipAddress: '203.0.113.1',
          userAgent: 'conformance',
          ...overrides,
        }
      }

      it('creates a session and finds it, active', async () => {
        if (!provider.sessions) return
        const session = newSession({ actor: { userId: 'conformance-staff' } })
        await provider.sessions.create(session)

        const stored = await provider.sessions.find(session.id)
        expect(stored).toMatchObject({
          id: session.id,
          userId: session.userId,
          method: 'password',
          amr: ['pwd'],
          actor: { userId: 'conformance-staff' },
        })
        expect(stored?.revokedAt ?? undefined).toBeUndefined()
        expect(await provider.sessions.find('unknown')).toBeUndefined()
      })

      it('lists the active sessions of a user, newest first', async () => {
        if (!provider.sessions) return
        const older = newSession({ createdAt: new Date(Date.now() - 60_000) })
        const newer = newSession()
        const ended = newSession({ expiresAt: new Date(Date.now() - 1000) })
        const revoked = newSession()
        const theirs = newSession({ userId: 'conformance-other' })
        for (const session of [older, newer, ended, revoked, theirs]) {
          await provider.sessions.create(session)
        }
        await provider.sessions.revoke(revoked.id, 'logout', new Date())

        const list = await provider.sessions.listByUser('conformance-user')
        expect(list.map((session) => session.id)).toEqual([newer.id, older.id])
      })

      it('updates the activity and the recent authentication', async () => {
        if (!provider.sessions) return
        const session = newSession()
        await provider.sessions.create(session)
        const at = new Date(Date.now() + 60_000)

        await provider.sessions.update(session.id, {
          lastActiveAt: at,
          reauthenticatedAt: at,
          mfaVerifiedAt: at,
          amr: ['pwd', 'otp', 'mfa'],
        })

        const stored = await provider.sessions.find(session.id)
        expect(stored?.lastActiveAt.getTime()).toBe(at.getTime())
        expect(stored?.reauthenticatedAt?.getTime()).toBe(at.getTime())
        expect(stored?.mfaVerifiedAt?.getTime()).toBe(at.getTime())
        expect(stored?.amr).toEqual(['pwd', 'otp', 'mfa'])
      })

      it('revokes a session once, with its reason', async () => {
        if (!provider.sessions) return
        const session = newSession()
        await provider.sessions.create(session)

        expect(
          await provider.sessions.revoke(session.id, 'user_revoked', new Date())
        ).toBe(true)
        expect(
          await provider.sessions.revoke(session.id, 'admin', new Date())
        ).toBe(false)
        expect(await provider.sessions.find(session.id)).toMatchObject({
          revokedReason: 'user_revoked',
        })
      })

      it('revokes the sessions of a user, but the one kept', async () => {
        if (!provider.sessions) return
        const kept = newSession()
        const others = [newSession(), newSession()]
        const theirs = newSession({ userId: 'conformance-other' })
        for (const session of [kept, ...others, theirs]) {
          await provider.sessions.create(session)
        }

        const revoked = await provider.sessions.revokeByUser(
          'conformance-user',
          'revoked_others',
          new Date(),
          { exceptSessionId: kept.id }
        )

        expect([...revoked].sort()).toEqual(
          others.map((session) => session.id).sort()
        )
        expect(
          (await provider.sessions.listByUser('conformance-user')).map(
            (session) => session.id
          )
        ).toEqual([kept.id])
        expect(
          await provider.sessions.listByUser('conformance-other')
        ).toHaveLength(1)
      })
    })

    describe('transactions', () => {
      it('runs fn with a provider and returns its result', async () => {
        if (!provider.transaction) return
        const token = newToken()

        const result = await provider.transaction(async (tx) => {
          await tx.storeRefreshToken(token)
          return 'done'
        })

        expect(result).toBe('done')
        expect(await provider.findRefreshToken(token.tokenHash)).toBeDefined()
      })

      it('discards the writes of a failed fn', async () => {
        if (!provider.transaction) return
        const token = newToken()

        await expect(
          provider.transaction(async (tx) => {
            await tx.storeRefreshToken(token)
            throw new Error('rollback')
          })
        ).rejects.toThrow('rollback')

        expect(await provider.findRefreshToken(token.tokenHash)).toBeUndefined()
      })

      it('records events inside a transaction', async () => {
        if (!provider.recordEvent) return
        const event = {
          type: 'session.revoked',
          occurredAt: new Date(),
          userId: 'conformance-user',
          sessionId: 'session-d',
          reason: 'logout',
        } as const
        await (provider.transaction
          ? provider.transaction((tx) => tx.recordEvent!(event))
          : provider.recordEvent(event))
      })
    })
  })
}
