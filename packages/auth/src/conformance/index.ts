import { beforeEach, describe, expect, it } from 'vitest'
import type { NewVerificationToken } from '../accounts/types.js'
import type { NewMfaFactor } from '../mfa/types.js'
import type { NewPasskey, PasskeyStore } from '../passkeys/types.js'
import type { IdentityStore, NewIdentity } from '../oauth/types.js'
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
 * `sessions`, `users`, `tokens`, `mfa` and `trustedDevices` stores,
 * `transaction()` and `recordEvent()` when defined. Run it against the
 * real database, in a test file of the app.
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

    describe('users store, when defined', () => {
      const META = {
        ipAddress: '203.0.113.1',
        userAgent: 'conformance',
        requestId: 'conformance',
        clientId: undefined,
      }
      const uniqueEmail = () => `conformance-${crypto.randomUUID()}@example.com`

      /** A new account, when the store creates accounts. */
      const createUser = async (email = uniqueEmail()) => {
        const { userId } = await provider.users!.create!(
          {
            email,
            passwordHash: 'hash-of-the-password',
            emailVerified: false,
            method: 'password',
            extra: {},
          },
          META
        )
        return { userId, email }
      }

      it('finds no account for an unknown user or address', async () => {
        const users = provider.users
        if (users?.findAccount) {
          expect(await users.findAccount('conformance-unknown')).toBeUndefined()
        }
        if (users?.findByEmail) {
          expect(await users.findByEmail(uniqueEmail())).toBeUndefined()
        }
      })

      it('creates an unverified account, found by id and by address', async () => {
        const users = provider.users
        if (!users?.create || !users.findAccount || !users.findByEmail) return
        const { userId, email } = await createUser()

        const account = await users.findAccount(userId)
        expect(account).toMatchObject({
          userId,
          email,
          emailVerified: false,
          hasPassword: true,
          passwordHash: 'hash-of-the-password',
        })
        expect(['unverified', 'active']).toContain(account?.status)
        expect((await users.findByEmail(email))?.userId).toBe(userId)
      })

      it('verifies the address and activates the account', async () => {
        const users = provider.users
        if (!users?.create || !users.markEmailVerified || !users.findAccount) {
          return
        }
        const { userId } = await createUser()

        await users.markEmailVerified(userId, new Date())

        expect(await users.findAccount(userId)).toMatchObject({
          emailVerified: true,
          status: 'active',
        })
      })

      it('stores a new password hash, or removes it', async () => {
        const users = provider.users
        if (!users?.create || !users.setPasswordHash || !users.findAccount) {
          return
        }
        const { userId } = await createUser()

        await users.setPasswordHash(userId, 'new-hash')
        expect(await users.findAccount(userId)).toMatchObject({
          passwordHash: 'new-hash',
          hasPassword: true,
        })
        await users.setPasswordHash(userId, null)
        expect(await users.findAccount(userId)).toMatchObject({
          passwordHash: null,
          hasPassword: false,
        })
      })

      it('changes the address, unless another account uses it', async () => {
        const users = provider.users
        if (!users?.create || !users.setEmail || !users.findByEmail) return
        const ada = await createUser()
        const grace = await createUser()
        const next = uniqueEmail()

        expect(await users.setEmail(ada.userId, grace.email)).toBe('taken')
        expect(await users.setEmail(ada.userId, next)).toBe('updated')
        expect((await users.findByEmail(next))?.userId).toBe(ada.userId)
        expect(await users.findByEmail(ada.email)).toBeUndefined()
      })
    })

    describe('tokens store, when defined', () => {
      const newLinkToken = (
        overrides: Partial<NewVerificationToken> = {}
      ): NewVerificationToken => ({
        purpose: 'password_reset',
        tokenHash: `hash-${crypto.randomUUID()}`,
        userId: `conformance-${crypto.randomUUID()}`,
        identifier: 'conformance@example.com',
        scope: null,
        payload: {},
        expiresAt: new Date(Date.now() + 60_000),
        maxAttempts: 1,
        ...overrides,
      })
      const query = (token: NewVerificationToken, at = new Date()) => ({
        tokenHash: token.tokenHash,
        purpose: token.purpose,
        at,
      })

      it('finds a valid token, and consumes it once', async () => {
        if (!provider.tokens) return
        const token = newLinkToken()
        const { id } = await provider.tokens.create(token)

        expect(await provider.tokens.find(query(token))).toMatchObject({
          id,
          userId: token.userId,
          identifier: token.identifier,
          attempts: 0,
        })
        expect(await provider.tokens.consume(query(token))).toMatchObject({
          id,
        })
        expect(await provider.tokens.consume(query(token))).toBeUndefined()
        expect(await provider.tokens.find(query(token))).toBeUndefined()
      })

      it('lets one of two parallel consumptions win', async () => {
        if (!provider.tokens) return
        const token = newLinkToken()
        await provider.tokens.create(token)

        const results = await Promise.all([
          provider.tokens.consume(query(token)),
          provider.tokens.consume(query(token)),
        ])

        expect(results.filter(Boolean)).toHaveLength(1)
      })

      it('stores tokens without user, replaced within their scope', async () => {
        if (!provider.tokens) return
        const scope = `conformance-${crypto.randomUUID()}@example.com`
        const first = newLinkToken({
          purpose: 'magic_link',
          userId: null,
          scope,
        })
        const other = newLinkToken({
          purpose: 'magic_link',
          userId: null,
          scope: `other-${scope}`,
        })
        const second = newLinkToken({
          purpose: 'magic_link',
          userId: null,
          scope,
          payload: { codeChallenge: 'challenge' },
        })
        await provider.tokens.create(first)
        await provider.tokens.create(other)
        await provider.tokens.create(second)

        expect(await provider.tokens.find(query(first))).toBeUndefined()
        expect(await provider.tokens.find(query(other))).toBeDefined()
        expect(await provider.tokens.consume(query(second))).toMatchObject({
          userId: null,
          scope,
          payload: { codeChallenge: 'challenge' },
        })
      })

      it('ignores expired tokens, and tokens of another purpose', async () => {
        if (!provider.tokens) return
        const token = newLinkToken()
        await provider.tokens.create(token)

        expect(
          await provider.tokens.find(
            query(token, new Date(Date.now() + 120_000))
          )
        ).toBeUndefined()
        expect(
          await provider.tokens.find({
            ...query(token),
            purpose: 'email_verification',
          })
        ).toBeUndefined()
      })

      it('invalidates the previous tokens of the same purpose and user', async () => {
        if (!provider.tokens) return
        const first = newLinkToken()
        const second = newLinkToken({ userId: first.userId })
        const other = newLinkToken({
          userId: first.userId,
          purpose: 'email_verification',
        })
        await provider.tokens.create(first)
        await provider.tokens.create(other)
        await provider.tokens.create(second)

        expect(await provider.tokens.find(query(first))).toBeUndefined()
        expect(await provider.tokens.find(query(second))).toBeDefined()
        expect(await provider.tokens.find(query(other))).toBeDefined()
      })

      it('invalidates the tokens of a user for some purposes', async () => {
        if (!provider.tokens) return
        const reset = newLinkToken()
        const verification = newLinkToken({
          userId: reset.userId,
          purpose: 'email_verification',
        })
        await provider.tokens.create(reset)
        await provider.tokens.create(verification)

        await provider.tokens.invalidate({
          userId: reset.userId!,
          purposes: ['password_reset'],
          at: new Date(),
        })

        expect(await provider.tokens.find(query(reset))).toBeUndefined()
        expect(await provider.tokens.find(query(verification))).toBeDefined()
      })

      it('counts the failed attempts, and refuses the token at the last', async () => {
        if (!provider.tokens?.recordFailedAttempt) return
        const token = newLinkToken({ purpose: 'mfa_challenge', maxAttempts: 3 })
        const { id } = await provider.tokens.create(token)

        expect(await provider.tokens.recordFailedAttempt(id)).toBe(1)
        expect(await provider.tokens.recordFailedAttempt(id)).toBe(2)
        expect(await provider.tokens.find(query(token))).toMatchObject({
          id,
          attempts: 2,
        })
        expect(await provider.tokens.recordFailedAttempt(id)).toBe(3)
        expect(await provider.tokens.find(query(token))).toBeUndefined()
        expect(await provider.tokens.consume(query(token))).toBeUndefined()
      })

      it('counts parallel failed attempts', async () => {
        if (!provider.tokens?.recordFailedAttempt) return
        const token = newLinkToken({ purpose: 'mfa_challenge', maxAttempts: 5 })
        const { id } = await provider.tokens.create(token)

        const attempts = await Promise.all([
          provider.tokens.recordFailedAttempt(id),
          provider.tokens.recordFailedAttempt(id),
        ])

        expect([...attempts].sort()).toEqual([1, 2])
      })

      it('replaces the payload of a token', async () => {
        if (!provider.tokens?.update) return
        const token = newLinkToken({
          purpose: 'mfa_challenge',
          payload: { codeHash: 'first' },
        })
        const { id } = await provider.tokens.create(token)

        await provider.tokens.update(id, { codeHash: 'second', sent: 2 })

        expect(await provider.tokens.find(query(token))).toMatchObject({
          id,
          payload: { codeHash: 'second', sent: 2 },
        })
      })
    })

    describe('mfa store, when defined', () => {
      const newUserId = () => `conformance-${crypto.randomUUID()}`
      const newFactor = (
        overrides: Partial<NewMfaFactor> = {}
      ): NewMfaFactor => ({
        userId: newUserId(),
        type: 'totp',
        label: 'Phone',
        secret: 'sealed-secret',
        phoneNumber: null,
        ...overrides,
      })
      const factorsOf = async (userId: string) =>
        Object.fromEntries(
          (await provider.mfa!.listFactors(userId)).map((factor) => [
            factor.id,
            factor,
          ])
        )

      it('creates a pending factor, listed with its user only', async () => {
        if (!provider.mfa) return
        const factor = newFactor()
        const sms = newFactor({
          userId: factor.userId,
          type: 'sms',
          label: null,
          secret: null,
          phoneNumber: '+33600000000',
        })
        const { factorId } = await provider.mfa.createFactor(factor)
        const { factorId: smsId } = await provider.mfa.createFactor(sms)
        await provider.mfa.createFactor(newFactor())

        const factors = await factorsOf(factor.userId)
        expect(Object.keys(factors).sort()).toEqual([factorId, smsId].sort())
        expect(factors[factorId]).toMatchObject({
          id: factorId,
          ...factor,
          primary: false,
          verifiedAt: null,
          lastUsedAt: null,
          lastUsedStep: null,
        })
        expect(factors[factorId]?.createdAt).toBeInstanceOf(Date)
        expect(factors[smsId]).toMatchObject({ ...sms, primary: false })
        expect(await provider.mfa.listFactors(newUserId())).toEqual([])
      })

      it('returns copies of the factors', async () => {
        if (!provider.mfa) return
        const factor = newFactor()
        await provider.mfa.createFactor(factor)

        const [listed] = await provider.mfa.listFactors(factor.userId)
        listed!.primary = true
        listed!.label = 'changed'

        expect(await provider.mfa.listFactors(factor.userId)).toMatchObject([
          { primary: false, label: 'Phone' },
        ])
      })

      it('verifies a factor, and makes it primary when asked', async () => {
        if (!provider.mfa) return
        const userId = newUserId()
        const { factorId: first } = await provider.mfa.createFactor(
          newFactor({ userId })
        )
        const { factorId: second } = await provider.mfa.createFactor(
          newFactor({ userId })
        )
        const at = new Date()

        await provider.mfa.verifyFactor(first, at, { makePrimary: true })
        await provider.mfa.verifyFactor(second, at, { makePrimary: false })

        let factors = await factorsOf(userId)
        expect(factors[first]?.verifiedAt?.getTime()).toBe(at.getTime())
        expect(factors[second]?.verifiedAt?.getTime()).toBe(at.getTime())
        expect(factors[first]?.primary).toBe(true)
        expect(factors[second]?.primary).toBe(false)

        await provider.mfa.verifyFactor(second, at, { makePrimary: true })

        factors = await factorsOf(userId)
        expect(factors[first]?.primary).toBe(false)
        expect(factors[second]?.primary).toBe(true)
      })

      it('keeps one primary factor per user', async () => {
        if (!provider.mfa) return
        const userId = newUserId()
        const ids: string[] = []
        for (let index = 0; index < 3; index += 1) {
          const { factorId } = await provider.mfa.createFactor(
            newFactor({ userId })
          )
          await provider.mfa.verifyFactor(factorId, new Date(), {
            makePrimary: false,
          })
          ids.push(factorId)
        }
        const other = newFactor()
        const { factorId: otherId } = await provider.mfa.createFactor(other)
        await provider.mfa.verifyFactor(otherId, new Date(), {
          makePrimary: true,
        })

        await provider.mfa.setPrimary(userId, ids[0]!)
        await provider.mfa.setPrimary(userId, ids[2]!)

        const factors = await provider.mfa.listFactors(userId)
        expect(
          factors.filter((factor) => factor.primary).map((factor) => factor.id)
        ).toEqual([ids[2]])
        expect((await provider.mfa.listFactors(other.userId))[0]?.primary).toBe(
          true
        )
      })

      it('deletes a factor', async () => {
        if (!provider.mfa) return
        const factor = newFactor()
        const { factorId } = await provider.mfa.createFactor(factor)
        const { factorId: kept } = await provider.mfa.createFactor(
          newFactor({ userId: factor.userId })
        )

        await provider.mfa.deleteFactor(factorId)

        expect(
          (await provider.mfa.listFactors(factor.userId)).map((item) => item.id)
        ).toEqual([kept])
      })

      it('records a use, and refuses a replayed time step', async () => {
        if (!provider.mfa) return
        const factor = newFactor()
        const { factorId } = await provider.mfa.createFactor(factor)
        const at = new Date()

        expect(
          await provider.mfa.touchFactor(factorId, { lastUsedAt: at })
        ).toBe(true)
        let [stored] = await provider.mfa.listFactors(factor.userId)
        expect(stored?.lastUsedAt?.getTime()).toBe(at.getTime())
        expect(stored?.lastUsedStep).toBeNull()

        const later = new Date(at.getTime() + 30_000)
        expect(
          await provider.mfa.touchFactor(factorId, {
            lastUsedAt: later,
            lastUsedStep: 10,
          })
        ).toBe(true)
        for (const step of [10, 9]) {
          expect(
            await provider.mfa.touchFactor(factorId, {
              lastUsedAt: new Date(at.getTime() + 60_000),
              lastUsedStep: step,
            })
          ).toBe(false)
        }
        ;[stored] = await provider.mfa.listFactors(factor.userId)
        expect(stored?.lastUsedAt?.getTime()).toBe(later.getTime())
        expect(stored?.lastUsedStep).toBe(10)

        expect(
          await provider.mfa.touchFactor(factorId, {
            lastUsedAt: later,
            lastUsedStep: 11,
          })
        ).toBe(true)
        ;[stored] = await provider.mfa.listFactors(factor.userId)
        expect(stored?.lastUsedStep).toBe(11)
      })

      it('lets one of two parallel uses of a time step win', async () => {
        if (!provider.mfa) return
        const { factorId } = await provider.mfa.createFactor(newFactor())
        const input = { lastUsedAt: new Date(), lastUsedStep: 20 }

        const results = await Promise.all([
          provider.mfa.touchFactor(factorId, input),
          provider.mfa.touchFactor(factorId, input),
        ])

        expect(results.filter(Boolean)).toHaveLength(1)
      })

      it('replaces, uses, counts and deletes the recovery codes', async () => {
        if (!provider.mfa) return
        const userId = newUserId()
        const otherId = newUserId()
        await provider.mfa.replaceRecoveryCodes(userId, [
          'k1.a',
          'k1.b',
          'k1.c',
        ])
        await provider.mfa.replaceRecoveryCodes(otherId, ['k1.a'])
        expect(await provider.mfa.countRecoveryCodes(userId)).toBe(3)

        expect(
          await provider.mfa.useRecoveryCode(
            userId,
            ['k0.b', 'k1.b'],
            new Date()
          )
        ).toEqual({ remaining: 2 })
        expect(
          await provider.mfa.useRecoveryCode(userId, ['k1.b'], new Date())
        ).toBeUndefined()
        expect(
          await provider.mfa.useRecoveryCode(userId, ['k1.z'], new Date())
        ).toBeUndefined()
        expect(
          await provider.mfa.useRecoveryCode(otherId, ['k1.b'], new Date())
        ).toBeUndefined()
        expect(await provider.mfa.countRecoveryCodes(userId)).toBe(2)
        expect(await provider.mfa.countRecoveryCodes(otherId)).toBe(1)

        await provider.mfa.replaceRecoveryCodes(userId, ['k1.d', 'k1.e'])
        expect(await provider.mfa.countRecoveryCodes(userId)).toBe(2)
        expect(
          await provider.mfa.useRecoveryCode(userId, ['k1.a'], new Date())
        ).toBeUndefined()
        expect(
          await provider.mfa.useRecoveryCode(userId, ['k1.e'], new Date())
        ).toEqual({ remaining: 1 })

        await provider.mfa.deleteRecoveryCodes(userId)
        expect(await provider.mfa.countRecoveryCodes(userId)).toBe(0)
        expect(await provider.mfa.countRecoveryCodes(otherId)).toBe(1)
      })

      it('lets one of two parallel uses of a recovery code win', async () => {
        if (!provider.mfa) return
        const userId = newUserId()
        await provider.mfa.replaceRecoveryCodes(userId, ['k1.a', 'k1.b'])

        const results = await Promise.all([
          provider.mfa.useRecoveryCode(userId, ['k1.a'], new Date()),
          provider.mfa.useRecoveryCode(userId, ['k1.a'], new Date()),
        ])

        expect(results.filter(Boolean)).toEqual([{ remaining: 1 }])
        expect(await provider.mfa.countRecoveryCodes(userId)).toBe(1)
      })
    })

    describe('trustedDevices store, when defined', () => {
      const META = {
        ipAddress: '203.0.113.1',
        userAgent: 'conformance',
        requestId: 'conformance',
        clientId: undefined,
      }
      const newDevice = (
        userId = `conformance-${crypto.randomUUID()}`,
        expiresAt = new Date(Date.now() + DAY)
      ) => ({
        userId,
        tokenHash: `hash-${crypto.randomUUID()}`,
        label: 'Firefox on macOS',
        expiresAt,
        meta: META,
      })

      it('finds a valid device of the user only', async () => {
        if (!provider.trustedDevices) return
        const device = newDevice()
        const { id } = await provider.trustedDevices.create(device)
        const at = new Date()
        const find = (overrides: object = {}) =>
          provider.trustedDevices!.findValid({
            userId: device.userId,
            tokenHash: device.tokenHash,
            at,
            ...overrides,
          })

        expect(await find()).toEqual({ id })
        expect(
          await find({ userId: `conformance-${crypto.randomUUID()}` })
        ).toBeUndefined()
        expect(await find({ tokenHash: 'hash-unknown' })).toBeUndefined()
        expect(
          await find({ at: new Date(device.expiresAt.getTime() + 1000) })
        ).toBeUndefined()

        await provider.trustedDevices.revoke(id, new Date())
        expect(await find()).toBeUndefined()
      })

      it('lists the active devices of a user, newest first', async () => {
        if (!provider.trustedDevices) return
        const older = newDevice()
        const { userId } = older
        const { id: olderId } = await provider.trustedDevices.create(older)
        // The creation dates of the two devices differ.
        await new Promise((resolve) => setTimeout(resolve, 5))
        const newer = newDevice(userId)
        const { id: newerId } = await provider.trustedDevices.create(newer)
        await provider.trustedDevices.create(
          newDevice(userId, new Date(Date.now() - 1000))
        )
        const { id: revokedId } = await provider.trustedDevices.create(
          newDevice(userId)
        )
        await provider.trustedDevices.revoke(revokedId, new Date())
        await provider.trustedDevices.create(newDevice())

        const list = await provider.trustedDevices.list(userId)

        expect(list.map((device) => device.id)).toEqual([newerId, olderId])
        expect(list[0]).toEqual({
          id: newerId,
          userId,
          label: newer.label,
          createdAt: expect.any(Date),
          expiresAt: expect.any(Date),
        })
        expect(list[0]?.expiresAt.getTime()).toBe(newer.expiresAt.getTime())
      })

      it('revokes a device once', async () => {
        if (!provider.trustedDevices) return
        const { id } = await provider.trustedDevices.create(newDevice())

        expect(await provider.trustedDevices.revoke(id, new Date())).toBe(true)
        expect(await provider.trustedDevices.revoke(id, new Date())).toBe(false)
      })

      it('revokes the active devices of a user, and counts them', async () => {
        if (!provider.trustedDevices) return
        const first = newDevice()
        const { userId } = first
        await provider.trustedDevices.create(first)
        await provider.trustedDevices.create(newDevice(userId))
        const { id: revokedId } = await provider.trustedDevices.create(
          newDevice(userId)
        )
        await provider.trustedDevices.revoke(revokedId, new Date())
        const theirs = newDevice()
        await provider.trustedDevices.create(theirs)

        expect(
          await provider.trustedDevices.revokeAll(userId, new Date())
        ).toBe(2)
        expect(await provider.trustedDevices.list(userId)).toEqual([])
        expect(await provider.trustedDevices.list(theirs.userId)).toHaveLength(
          1
        )
        expect(
          await provider.trustedDevices.revokeAll(userId, new Date())
        ).toBe(0)
      })
    })

    describe('passkeys store, when defined', () => {
      const newPasskey = (userId = `conformance-${crypto.randomUUID()}`) => ({
        userId,
        credentialId: `cred-${crypto.randomUUID()}`,
        publicKey: 'pQECAyYgASFYIA',
        counter: 0,
        transports: ['internal', 'hybrid'],
        deviceType: 'multiDevice' as const,
        backedUp: true,
        name: 'MacBook',
        aaguid: '00000000-0000-0000-0000-000000000000',
      })
      /** Creates a passkey with a fresh credential ID, and returns its id. */
      const createPasskey = async (store: PasskeyStore, input: NewPasskey) => {
        const created = await store.create(input)
        if (created === 'taken') {
          throw new Error('conformance: fresh credential ID reported taken.')
        }
        return created.id
      }

      it('stores a passkey and finds it by credential ID', async () => {
        if (!provider.passkeys) return
        const input = newPasskey()

        const id = await createPasskey(provider.passkeys, input)

        const found = await provider.passkeys.findByCredentialId(
          input.credentialId
        )
        expect(found).toEqual({
          ...input,
          id,
          createdAt: expect.any(Date),
          lastUsedAt: null,
        })
        expect(
          await provider.passkeys.findByCredentialId('cred-unknown')
        ).toBeUndefined()
      })

      it('refuses a credential ID already stored', async () => {
        if (!provider.passkeys) return
        const input = newPasskey()
        await provider.passkeys.create(input)

        expect(await provider.passkeys.create(newPasskey())).not.toBe('taken')
        expect(
          await provider.passkeys.create({
            ...newPasskey(),
            credentialId: input.credentialId,
          })
        ).toBe('taken')
      })

      it('lists the passkeys of a user, oldest first', async () => {
        if (!provider.passkeys) return
        const first = newPasskey()
        const { userId } = first
        const olderId = await createPasskey(provider.passkeys, first)
        // The creation dates of the two passkeys differ.
        await new Promise((resolve) => setTimeout(resolve, 5))
        const newerId = await createPasskey(
          provider.passkeys,
          newPasskey(userId)
        )
        const theirs = newPasskey()
        await provider.passkeys.create(theirs)

        const list = await provider.passkeys.list(userId)

        expect(list.map((passkey) => passkey.id)).toEqual([olderId, newerId])
        expect(list[0]).toMatchObject({
          userId,
          credentialId: first.credentialId,
        })
        expect(await provider.passkeys.list(theirs.userId)).toHaveLength(1)
        expect(
          await provider.passkeys.list(`conformance-${crypto.randomUUID()}`)
        ).toEqual([])
      })

      it('records the usage of a passkey', async () => {
        if (!provider.passkeys) return
        const input = newPasskey()
        const id = await createPasskey(provider.passkeys, input)
        const lastUsedAt = new Date(Date.now() + 1000)

        await provider.passkeys.updateUsage(id, {
          counter: 7,
          lastUsedAt,
          backedUp: false,
        })

        const found = await provider.passkeys.findByCredentialId(
          input.credentialId
        )
        expect(found?.counter).toBe(7)
        expect(found?.backedUp).toBe(false)
        expect(found?.lastUsedAt?.getTime()).toBe(lastUsedAt.getTime())
      })

      it('renames and deletes a passkey', async () => {
        if (!provider.passkeys) return
        const input = newPasskey()
        const id = await createPasskey(provider.passkeys, input)

        await provider.passkeys.rename(id, 'YubiKey')
        expect(
          (await provider.passkeys.findByCredentialId(input.credentialId))?.name
        ).toBe('YubiKey')

        await provider.passkeys.delete(id)
        expect(
          await provider.passkeys.findByCredentialId(input.credentialId)
        ).toBeUndefined()
        expect(await provider.passkeys.list(input.userId)).toEqual([])
      })
    })

    describe('identities store, when defined', () => {
      const newIdentity = (userId = `conformance-${crypto.randomUUID()}`) => ({
        userId,
        provider: 'google',
        subject: `sub-${crypto.randomUUID()}`,
        email: 'ada@example.com',
        tokens: 'sealed-tokens',
      })
      /** Creates an identity with a fresh subject, and returns its id. */
      const createIdentity = async (
        store: IdentityStore,
        input: NewIdentity
      ) => {
        const created = await store.create(input)
        if (created === 'taken') {
          throw new Error('conformance: fresh subject reported taken.')
        }
        return created.id
      }

      it('stores an identity and finds it by provider and subject', async () => {
        if (!provider.identities) return
        const input = newIdentity()

        const id = await createIdentity(provider.identities, input)

        expect(
          await provider.identities.find({
            provider: input.provider,
            subject: input.subject,
          })
        ).toEqual({
          ...input,
          id,
          createdAt: expect.any(Date),
          lastUsedAt: null,
        })
        expect(
          await provider.identities.find({
            provider: input.provider,
            subject: 'sub-unknown',
          })
        ).toBeUndefined()
      })

      it('refuses a provider account already linked', async () => {
        if (!provider.identities) return
        const input = newIdentity()
        await provider.identities.create(input)

        expect(await provider.identities.create({ ...input })).toBe('taken')
        expect(
          await provider.identities.create({
            ...newIdentity(),
            subject: input.subject,
          })
        ).toBe('taken')
        expect(
          await provider.identities.create({
            ...newIdentity(),
            provider: 'github',
            subject: input.subject,
          })
        ).not.toBe('taken')
      })

      it('lists the identities of a user, oldest first', async () => {
        if (!provider.identities) return
        const first = newIdentity()
        const { userId } = first
        const olderId = await createIdentity(provider.identities, first)
        // The creation dates of the two identities differ.
        await new Promise((resolve) => setTimeout(resolve, 5))
        const newerId = await createIdentity(provider.identities, {
          ...newIdentity(userId),
          provider: 'github',
        })
        const theirs = newIdentity()
        await provider.identities.create(theirs)

        const list = await provider.identities.listByUser(userId)

        expect(list.map((identity) => identity.id)).toEqual([olderId, newerId])
        expect(list[0]).toMatchObject({ userId, subject: first.subject })
        expect(
          await provider.identities.listByUser(theirs.userId)
        ).toHaveLength(1)
        expect(
          await provider.identities.listByUser(
            `conformance-${crypto.randomUUID()}`
          )
        ).toEqual([])
      })

      it('records a login, with or without tokens', async () => {
        if (!provider.identities) return
        const input = newIdentity()
        const id = await createIdentity(provider.identities, input)
        const key = { provider: input.provider, subject: input.subject }
        const lastUsedAt = new Date(Date.now() + 1000)

        await provider.identities.update(id, {
          lastUsedAt,
          email: 'ada@new.example.com',
        })
        let found = await provider.identities.find(key)
        expect(found?.lastUsedAt?.getTime()).toBe(lastUsedAt.getTime())
        expect(found?.email).toBe('ada@new.example.com')
        expect(found?.tokens).toBe('sealed-tokens')

        await provider.identities.update(id, {
          lastUsedAt,
          email: null,
          tokens: null,
        })
        found = await provider.identities.find(key)
        expect(found?.email).toBeNull()
        expect(found?.tokens).toBeNull()

        await provider.identities.update(id, {
          lastUsedAt,
          email: null,
          tokens: 'sealed-new',
        })
        expect((await provider.identities.find(key))?.tokens).toBe('sealed-new')
      })

      it('deletes an identity', async () => {
        if (!provider.identities) return
        const input = newIdentity()
        const id = await createIdentity(provider.identities, input)

        await provider.identities.delete(id)

        expect(
          await provider.identities.find({
            provider: input.provider,
            subject: input.subject,
          })
        ).toBeUndefined()
        expect(await provider.identities.listByUser(input.userId)).toEqual([])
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
