import { beforeEach, describe, expect, it } from 'vitest'
import type { TestContext } from 'vitest'
import type { NewVerificationToken } from '../accounts/types.js'
import type { NewMfaFactor } from '../mfa/types.js'
import type { NewPasskey, PasskeyStore } from '../passkeys/types.js'
import type { IdentityStore, NewIdentity } from '../oauth/types.js'
import type {
  AccountStatus,
  DataProvider,
  NewRefreshToken,
  NewSession,
  UserStore,
} from '../types.js'

/**
 * Optional members of the data provider the suite tests. `true`: the
 * member must exist, its tests run and fail without it. `false`: its
 * tests are skipped. Omitted: its tests run when the member exists, and
 * are skipped otherwise.
 */
export interface ConformanceFeatures {
  /** The `sessions` store. */
  sessions?: boolean
  /** The `users` store. Its optional methods are tested when defined. */
  users?: boolean
  /** The `tokens` store. Its optional methods are tested when defined. */
  tokens?: boolean
  /** The `mfa` store. */
  mfa?: boolean
  /** The `trustedDevices` store. */
  trustedDevices?: boolean
  /** The `passkeys` store. */
  passkeys?: boolean
  /** The `identities` store. */
  identities?: boolean
  /** The `transaction()` method. */
  transaction?: boolean
  /** The `recordEvent()` method. */
  recordEvent?: boolean
  /** The `isSessionRevoked()` method. */
  isSessionRevoked?: boolean
  /** The `updatePasswordHash()` method, tested with the `users` store. */
  updatePasswordHash?: boolean
}

export interface DescribeDataProviderOptions {
  /** Name of the suite. Defaults to `DataProvider conformance`. */
  name?: string
  /** The data provider under test, over the real database. */
  create: () => DataProvider | Promise<DataProvider>
  /** Empties the tables of the auth service, before each test. */
  reset?: () => void | Promise<void>
  /**
   * The optional stores and methods the data provider implements: a
   * feature set to `true` fails the suite when the provider lacks it, a
   * feature set to `false` skips its tests. Omitted features are tested
   * when the provider defines them.
   */
  features?: ConformanceFeatures
  /**
   * Creates a user row, for the tables with a foreign key to the users.
   * The suite seeds its users after `create`, before each test, and
   * stores their ids in the rows it writes. Without it, the suite uses
   * fresh random user ids. Create the account with `status` when given
   * (`active` otherwise) and with `email` as given: the tests of the
   * suspended accounts and of the case of the addresses need both.
   */
  seedUser?: (input: {
    email: string
    status?: AccountStatus
  }) => Promise<{ userId: string }>
}

const OPTIONS = [
  'name',
  'create',
  'reset',
  'features',
  'seedUser',
] satisfies (keyof DescribeDataProviderOptions)[]

type ConformanceFeature = keyof ConformanceFeatures

const STORES = [
  'sessions',
  'users',
  'tokens',
  'mfa',
  'trustedDevices',
  'passkeys',
  'identities',
] satisfies (ConformanceFeature & keyof DataProvider)[]

const METHODS = [
  'transaction',
  'recordEvent',
  'isSessionRevoked',
  'updatePasswordHash',
] satisfies (ConformanceFeature & keyof DataProvider)[]

const FEATURES: string[] = [...STORES, ...METHODS]

const DAY = 24 * 60 * 60 * 1000

const META = {
  ipAddress: '203.0.113.1',
  userAgent: 'conformance',
  requestId: 'conformance',
  clientId: undefined,
}

const uniqueId = () => `conformance-${crypto.randomUUID()}`
const uniqueEmail = () => `${uniqueId()}@example.com`

/** Waits until the creation dates of two rows differ. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

/**
 * Calls of the race tests: more than two, so that check-then-act code
 * fails whatever the timing.
 */
const RACE = 8

/** `call` made `RACE` times in parallel, with the index of each call. */
const race = <T>(call: (index: number) => Promise<T>) =>
  Promise.all(Array.from({ length: RACE }, (_, index) => call(index)))

/** Rows written in the stores of a provider, by the transaction tests. */
interface StoreRows {
  /** The stores written. */
  written: string[]
  /** The stores where `reader` finds the rows. */
  read: (reader: DataProvider) => Promise<string[]>
}

const validate = (options: DescribeDataProviderOptions) => {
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
  const { features } = options
  if (features !== undefined) {
    if (typeof features !== 'object' || features === null) {
      throw new TypeError(
        'describeDataProvider(): features must be an object of booleans.'
      )
    }
    for (const [key, value] of Object.entries(features)) {
      if (!FEATURES.includes(key)) {
        throw new TypeError(`describeDataProvider(): unknown feature "${key}".`)
      }
      if (typeof value !== 'boolean') {
        throw new TypeError(
          `describeDataProvider(): features.${key} must be a boolean.`
        )
      }
    }
  }
  if (
    options.seedUser !== undefined &&
    typeof options.seedUser !== 'function'
  ) {
    throw new TypeError('describeDataProvider(): seedUser must be a function.')
  }
}

/**
 * A Vitest suite asserting the contract of a data provider: refresh token
 * storage, single use and revocation, the optional stores (`sessions`,
 * `users`, `tokens`, `mfa`, `trustedDevices`, `passkeys`, `identities`)
 * and methods (`isSessionRevoked()`, `transaction()`, `recordEvent()`),
 * and the atomicity of the methods whose contract states it, with
 * parallel calls. Run it against the real database, in a test file of the
 * app.
 *
 * @example
 * describeDataProvider({
 *   name: 'Prisma provider',
 *   create: () => createPrismaAuthProvider(prisma),
 *   reset: () => truncateAuthTables(prisma),
 *   features: {
 *     sessions: true,
 *     tokens: true,
 *     users: true,
 *     mfa: true,
 *     trustedDevices: true,
 *     passkeys: true,
 *     identities: true,
 *   },
 *   seedUser: (input) => createTestUser(prisma, input),
 * })
 */
export const describeDataProvider = (options: DescribeDataProviderOptions) => {
  validate(options)
  const features = options.features ?? {}

  describe(options.name ?? 'DataProvider conformance', () => {
    let provider: DataProvider
    /** The seeded users: the main one, another one, a staff member. */
    let user: string
    let otherUser: string
    let staffUser: string

    const seed = async (
      input: { email?: string; status?: AccountStatus } = {}
    ) => {
      if (!options.seedUser) return uniqueId()
      const seeded = await options.seedUser({
        email: input.email ?? uniqueEmail(),
        ...(input.status && { status: input.status }),
      })
      if (typeof seeded?.userId !== 'string') {
        throw new TypeError(
          'describeDataProvider(): seedUser must resolve to { userId: string }.'
        )
      }
      return seeded.userId
    }

    beforeEach(async () => {
      await options.reset?.()
      provider = await options.create()
      user = await seed()
      otherUser = await seed()
      staffUser = await seed()
    })

    /**
     * The member of the provider for `feature`. Without it, fails the
     * test when `features` requires it, and skips the test otherwise.
     */
    const need = <F extends ConformanceFeature>(
      ctx: TestContext,
      feature: F
    ): NonNullable<DataProvider[F]> => {
      const member = provider[feature]
      if (member != null) return member
      const label = (METHODS as string[]).includes(feature)
        ? `${feature}() method`
        : `${feature} store`
      if (features[feature] === true) {
        throw new Error(
          `describeDataProvider(): features.${feature} is true, but the data provider has no ${label}.`
        )
      }
      return ctx.skip(`the data provider has no ${label}`)
    }

    /** A describe block skipped when `features` disables `feature`. */
    const describeFeature = (
      feature: ConformanceFeature,
      title: string,
      body: () => void
    ) => describe.skipIf(features[feature] === false)(title, body)

    /** A test skipped when `features` disables `feature`. */
    const itFeature = (feature: ConformanceFeature) =>
      it.skipIf(features[feature] === false)

    const newToken = (
      overrides: Partial<NewRefreshToken> = {}
    ): NewRefreshToken => {
      const id = crypto.randomUUID()
      return {
        tokenHash: `hash-${id}`,
        userId: user,
        accessTokenId: `jti-${id}`,
        sessionId: `sid-${id}`,
        expiresAt: new Date(Date.now() + DAY),
        ...overrides,
      }
    }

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
        const sessionId = `sid-${crypto.randomUUID()}`
        const first = newToken({ sessionId })
        const rotated = newToken({ sessionId })
        const other = newToken()
        for (const token of [first, rotated, other]) {
          await provider.storeRefreshToken(token)
        }

        await provider.revokeSessionTokens(sessionId)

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
        const theirs = newToken({ userId: otherUser })
        for (const token of [...mine, theirs]) {
          await provider.storeRefreshToken(token)
        }

        await provider.revokeUserTokens(user)

        for (const token of mine) {
          expect(
            (await provider.findRefreshToken(token.tokenHash))?.revokedAt
          ).toBeInstanceOf(Date)
        }
        expect(
          (await provider.findRefreshToken(theirs.tokenHash))?.revokedAt ?? null
        ).toBeNull()
      })

      itFeature('isSessionRevoked')(
        'reports a revoked session, with isSessionRevoked()',
        async (ctx) => {
          const isSessionRevoked = need(ctx, 'isSessionRevoked').bind(provider)
          const token = newToken()
          await provider.storeRefreshToken(token)

          expect(await isSessionRevoked(token.sessionId)).toBe(false)
          await provider.revokeSessionTokens(token.sessionId)
          expect(await isSessionRevoked(token.sessionId)).toBe(true)
        }
      )
    })

    describeFeature('sessions', 'sessions store', () => {
      const newSession = (overrides: Partial<NewSession> = {}): NewSession => {
        const now = new Date()
        return {
          id: `sid-${crypto.randomUUID()}`,
          userId: user,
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

      it('creates a session and finds it, active', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const session = newSession({ actor: { userId: staffUser } })
        await sessions.create(session)

        const stored = await sessions.find(session.id)
        expect(stored).toMatchObject({
          id: session.id,
          userId: session.userId,
          method: 'password',
          amr: ['pwd'],
          actor: { userId: staffUser },
        })
        expect(stored?.revokedAt ?? undefined).toBeUndefined()
        expect(await sessions.find('unknown')).toBeUndefined()
      })

      it('lists the active sessions of a user, newest first', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const older = newSession({ createdAt: new Date(Date.now() - 60_000) })
        const newer = newSession()
        const ended = newSession({ expiresAt: new Date(Date.now() - 1000) })
        const revoked = newSession()
        const theirs = newSession({ userId: otherUser })
        for (const session of [older, newer, ended, revoked, theirs]) {
          await sessions.create(session)
        }
        await sessions.revoke(revoked.id, 'logout', new Date())

        const list = await sessions.listByUser(user)
        expect(list.map((session) => session.id)).toEqual([newer.id, older.id])
      })

      it('updates the activity and the recent authentication', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const session = newSession()
        await sessions.create(session)
        const at = new Date(Date.now() + 60_000)

        await sessions.update(session.id, {
          lastActiveAt: at,
          reauthenticatedAt: at,
          mfaVerifiedAt: at,
          amr: ['pwd', 'otp', 'mfa'],
        })

        const stored = await sessions.find(session.id)
        expect(stored?.lastActiveAt.getTime()).toBe(at.getTime())
        expect(stored?.reauthenticatedAt?.getTime()).toBe(at.getTime())
        expect(stored?.mfaVerifiedAt?.getTime()).toBe(at.getTime())
        expect(stored?.amr).toEqual(['pwd', 'otp', 'mfa'])
      })

      it('updates the fields of the patch only', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const created = new Date(Date.now() - 60_000)
        const session = newSession({
          amr: ['pwd', 'otp', 'mfa'],
          createdAt: created,
          lastActiveAt: created,
          mfaVerifiedAt: created,
        })
        await sessions.create(session)
        const reauthenticatedAt = new Date(Date.now() - 30_000)
        await sessions.update(session.id, { reauthenticatedAt })
        const at = new Date()

        await sessions.update(session.id, { lastActiveAt: at })

        const stored = await sessions.find(session.id)
        expect(stored?.lastActiveAt.getTime()).toBe(at.getTime())
        expect(stored?.mfaVerifiedAt?.getTime()).toBe(created.getTime())
        expect(stored?.reauthenticatedAt?.getTime()).toBe(
          reauthenticatedAt.getTime()
        )
        expect(stored?.amr).toEqual(['pwd', 'otp', 'mfa'])
        expect(stored?.revokedAt ?? undefined).toBeUndefined()
      })

      it('revokes a session once, with its reason', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const session = newSession()
        await sessions.create(session)

        expect(
          await sessions.revoke(session.id, 'user_revoked', new Date())
        ).toBe(true)
        expect(await sessions.revoke(session.id, 'admin', new Date())).toBe(
          false
        )
        expect(await sessions.find(session.id)).toMatchObject({
          revokedReason: 'user_revoked',
        })
      })

      it('lets one of parallel revocations win', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const session = newSession()
        await sessions.create(session)
        const reasons = ['logout', 'admin'] as const

        const results = await race((index) =>
          sessions.revoke(session.id, reasons[index % 2]!, new Date())
        )

        expect(results.filter(Boolean)).toHaveLength(1)
        expect(await sessions.find(session.id)).toMatchObject({
          revokedReason: reasons[results.indexOf(true) % 2],
        })
      })

      it('revokes the sessions of a user, but the one kept', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const kept = newSession()
        const others = [newSession(), newSession()]
        const theirs = newSession({ userId: otherUser })
        for (const session of [kept, ...others, theirs]) {
          await sessions.create(session)
        }

        const revoked = await sessions.revokeByUser(
          user,
          'revoked_others',
          new Date(),
          { exceptSessionId: kept.id }
        )

        expect([...revoked].sort()).toEqual(
          others.map((session) => session.id).sort()
        )
        expect(
          (await sessions.listByUser(user)).map((session) => session.id)
        ).toEqual([kept.id])
        expect(await sessions.listByUser(otherUser)).toHaveLength(1)
      })

      it('reports each session once, through parallel revocations of a user', async (ctx) => {
        const sessions = need(ctx, 'sessions')
        const created = [newSession(), newSession(), newSession()]
        for (const session of created) await sessions.create(session)

        const results = await race(() =>
          sessions.revokeByUser(user, 'admin', new Date())
        )

        expect(results.flat().sort()).toEqual(
          created.map((session) => session.id).sort()
        )
        expect(await sessions.listByUser(user)).toEqual([])
      })

      itFeature('isSessionRevoked')(
        'reports the sessions revoked by the store to isSessionRevoked()',
        async (ctx) => {
          const sessions = need(ctx, 'sessions')
          const isSessionRevoked = need(ctx, 'isSessionRevoked').bind(provider)
          const revoked = newSession()
          const ofUser = newSession()
          const kept = newSession({ userId: otherUser })
          for (const session of [revoked, ofUser, kept]) {
            await sessions.create(session)
          }
          expect(await isSessionRevoked(revoked.id)).toBe(false)

          await sessions.revoke(revoked.id, 'logout', new Date())
          await sessions.revokeByUser(user, 'admin', new Date())

          expect(await isSessionRevoked(revoked.id)).toBe(true)
          expect(await isSessionRevoked(ofUser.id)).toBe(true)
          expect(await isSessionRevoked(kept.id)).toBe(false)
        }
      )
    })

    describeFeature('users', 'users store', () => {
      /** A new account, through the `create` method of the store. */
      const createUser = async (users: UserStore, email = uniqueEmail()) => {
        if (!users.create) throw new Error('conformance: no users.create.')
        const { userId } = await users.create(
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

      it('finds no account for an unknown user or address', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.findAccount && !users.findByEmail) {
          return ctx.skip('the users store has no findAccount or findByEmail')
        }
        if (users.findAccount) {
          expect(await users.findAccount(uniqueId())).toBeUndefined()
        }
        if (users.findByEmail) {
          expect(await users.findByEmail(uniqueEmail())).toBeUndefined()
        }
      })

      it('creates an unverified account, found by id and by address', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.findAccount || !users.findByEmail) {
          return ctx.skip(
            'the users store has no create, findAccount or findByEmail'
          )
        }
        const { userId, email } = await createUser(users)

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

      it('verifies the address and activates the account', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.markEmailVerified || !users.findAccount) {
          return ctx.skip(
            'the users store has no create, markEmailVerified or findAccount'
          )
        }
        const { userId } = await createUser(users)

        await users.markEmailVerified(userId, new Date())

        expect(await users.findAccount(userId)).toMatchObject({
          emailVerified: true,
          status: 'active',
        })
      })

      it('stores a new password hash, or removes it', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.setPasswordHash || !users.findAccount) {
          return ctx.skip(
            'the users store has no create, setPasswordHash or findAccount'
          )
        }
        const { userId } = await createUser(users)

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

      itFeature('updatePasswordHash')(
        'stores a new hash over the hash the login checked only',
        async (ctx) => {
          const users = need(ctx, 'users')
          const updatePasswordHash = need(ctx, 'updatePasswordHash').bind(
            provider
          )
          if (!users.create || !users.findAccount) {
            return ctx.skip('the users store has no create or findAccount')
          }
          const { userId } = await createUser(users)

          // A reset changed the hash since the login read it.
          await updatePasswordHash(userId, 'rehash-of-stale', 'stale-hash')
          expect((await users.findAccount(userId))?.passwordHash).toBe(
            'hash-of-the-password'
          )
          await updatePasswordHash(userId, 'rehash', 'hash-of-the-password')
          expect((await users.findAccount(userId))?.passwordHash).toBe('rehash')
        }
      )

      it('changes the address, unless another account uses it', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.setEmail || !users.findByEmail) {
          return ctx.skip(
            'the users store has no create, setEmail or findByEmail'
          )
        }
        const ada = await createUser(users)
        const grace = await createUser(users)
        const next = uniqueEmail()

        expect(await users.setEmail(ada.userId, grace.email)).toBe('taken')
        expect(await users.setEmail(ada.userId, next)).toBe('updated')
        expect((await users.findByEmail(next))?.userId).toBe(ada.userId)
        expect(await users.findByEmail(ada.email)).toBeUndefined()
      })

      it('gives an address to one of parallel changes', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.setEmail || !users.findByEmail) {
          return ctx.skip(
            'the users store has no create, setEmail or findByEmail'
          )
        }
        const setEmail = users.setEmail.bind(users)
        const accounts = await race(() => createUser(users))
        const next = uniqueEmail()

        const results = await race((index) =>
          setEmail(accounts[index]!.userId, next)
        )

        expect(results.filter((result) => result === 'updated')).toHaveLength(1)
        const winner = accounts[results.indexOf('updated')]
        expect((await users.findByEmail(next))?.userId).toBe(winner?.userId)
      })

      it('refuses an address another account uses', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.findByEmail) {
          return ctx.skip('the users store has no create or findByEmail')
        }
        const first = await createUser(users)

        const outcome = await createUser(users, first.email).then(
          () => 'created',
          () => 'refused'
        )

        expect(outcome).toBe('refused')
        expect((await users.findByEmail(first.email))?.userId).toBe(
          first.userId
        )
      })

      it('refuses an address another account uses with another case', async (ctx) => {
        const users = need(ctx, 'users')
        if (!options.seedUser) return ctx.skip('the suite has no seedUser')
        if (!users.create || !users.findByEmail) {
          return ctx.skip('the users store has no create or findByEmail')
        }
        // An account of the app, stored with its own case.
        const email = `Case-${uniqueId()}@Example.COM`
        const userId = await seed({ email })

        const outcome = await createUser(users, email.toLowerCase()).then(
          () => 'created',
          () => 'refused'
        )

        expect(outcome).toBe('refused')
        expect((await users.findByEmail(email.toLowerCase()))?.userId).toBe(
          userId
        )
      })

      it('creates one account of parallel sign-ups with one address', async (ctx) => {
        const users = need(ctx, 'users')
        if (!users.create || !users.findByEmail) {
          return ctx.skip('the users store has no create or findByEmail')
        }
        const email = uniqueEmail()

        const results = await race(() =>
          createUser(users, email).then(
            ({ userId }) => userId,
            () => undefined
          )
        )

        const created = results.filter((userId) => userId !== undefined)
        expect(created).toHaveLength(1)
        expect((await users.findByEmail(email))?.userId).toBe(created[0])
      })

      it('keeps a suspended or disabled account so, verified or given an address', async (ctx) => {
        const users = need(ctx, 'users')
        if (!options.seedUser) return ctx.skip('the suite has no seedUser')
        if (
          !users.findAccount ||
          (!users.markEmailVerified && !users.setEmail)
        ) {
          return ctx.skip(
            'the users store has no findAccount, markEmailVerified or setEmail'
          )
        }
        for (const status of ['suspended', 'disabled'] as const) {
          const userId = await seed({ status })
          const seeded = (await users.findAccount(userId))?.status
          if (seeded !== status) {
            throw new Error(
              `describeDataProvider(): seedUser must create the account with input.status ("${status}"), found "${seeded}".`
            )
          }

          if (users.markEmailVerified) {
            await users.markEmailVerified(userId, new Date())
            expect((await users.findAccount(userId))?.status).toBe(status)
          }
          if (users.setEmail) {
            expect(await users.setEmail(userId, uniqueEmail())).toBe('updated')
            expect((await users.findAccount(userId))?.status).toBe(status)
          }
        }
      })
    })

    describeFeature('tokens', 'tokens store', () => {
      const newLinkToken = (
        overrides: Partial<NewVerificationToken> = {}
      ): NewVerificationToken => ({
        purpose: 'password_reset',
        tokenHash: `hash-${crypto.randomUUID()}`,
        userId: user,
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

      it('finds a valid token, and consumes it once', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const token = newLinkToken()
        const { id } = await tokens.create(token)

        expect(await tokens.find(query(token))).toMatchObject({
          id,
          userId: token.userId,
          identifier: token.identifier,
          attempts: 0,
        })
        expect(await tokens.consume(query(token))).toMatchObject({ id })
        expect(await tokens.consume(query(token))).toBeUndefined()
        expect(await tokens.find(query(token))).toBeUndefined()
      })

      it('lets one of parallel consumptions win', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const token = newLinkToken()
        await tokens.create(token)

        const results = await race(() => tokens.consume(query(token)))

        expect(results.filter(Boolean)).toHaveLength(1)
      })

      it('stores tokens without user, replaced within their scope', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const scope = uniqueEmail()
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
        await tokens.create(first)
        await tokens.create(other)
        await tokens.create(second)

        expect(await tokens.find(query(first))).toBeUndefined()
        expect(await tokens.find(query(other))).toBeDefined()
        expect(await tokens.consume(query(second))).toMatchObject({
          userId: null,
          scope,
          payload: { codeChallenge: 'challenge' },
        })
      })

      it('ignores expired tokens, and tokens of another purpose', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const token = newLinkToken()
        await tokens.create(token)

        expect(
          await tokens.find(query(token, new Date(Date.now() + 120_000)))
        ).toBeUndefined()
        expect(
          await tokens.find({ ...query(token), purpose: 'email_verification' })
        ).toBeUndefined()
      })

      it('consumes no expired token, nor a token of another purpose', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const token = newLinkToken()
        const { id } = await tokens.create(token)

        expect(
          await tokens.consume(query(token, new Date(Date.now() + 120_000)))
        ).toBeUndefined()
        expect(
          await tokens.consume({
            ...query(token),
            purpose: 'email_verification',
          })
        ).toBeUndefined()
        // The refused consumptions leave the token valid.
        expect(await tokens.consume(query(token))).toMatchObject({ id })
      })

      it('consumes no token out of attempts', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        if (!tokens.recordFailedAttempt) {
          return ctx.skip('the tokens store has no recordFailedAttempt')
        }
        const token = newLinkToken({
          purpose: 'passkey_challenge',
          maxAttempts: 2,
        })
        const { id } = await tokens.create(token)
        await tokens.recordFailedAttempt(id)
        await tokens.recordFailedAttempt(id)

        expect(await tokens.consume(query(token))).toBeUndefined()
      })

      it('invalidates the previous tokens of the same purpose and user', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const first = newLinkToken()
        const second = newLinkToken()
        const other = newLinkToken({ purpose: 'email_verification' })
        const theirs = newLinkToken({ userId: otherUser })
        await tokens.create(first)
        await tokens.create(other)
        await tokens.create(theirs)
        await tokens.create(second)

        expect(await tokens.find(query(first))).toBeUndefined()
        expect(await tokens.find(query(second))).toBeDefined()
        expect(await tokens.find(query(other))).toBeDefined()
        expect(await tokens.find(query(theirs))).toBeDefined()
      })

      it('keeps one valid token of parallel creations', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const created = Array.from({ length: RACE }, () => newLinkToken())

        await race((index) => tokens.create(created[index]!))

        const valid = await Promise.all(
          created.map((token) => tokens.find(query(token)))
        )
        expect(valid.filter(Boolean)).toHaveLength(1)
      })

      it('invalidates the tokens of a user for some purposes', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        const reset = newLinkToken()
        const verification = newLinkToken({ purpose: 'email_verification' })
        const theirs = newLinkToken({ userId: otherUser })
        await tokens.create(reset)
        await tokens.create(verification)
        await tokens.create(theirs)

        await tokens.invalidate({
          userId: user,
          purposes: ['password_reset'],
          at: new Date(),
        })

        expect(await tokens.find(query(reset))).toBeUndefined()
        expect(await tokens.find(query(verification))).toBeDefined()
        expect(await tokens.find(query(theirs))).toBeDefined()
      })

      it('counts the failed attempts, and refuses the token at the last', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        if (!tokens.recordFailedAttempt) {
          return ctx.skip('the tokens store has no recordFailedAttempt')
        }
        const token = newLinkToken({ purpose: 'mfa_challenge', maxAttempts: 3 })
        const { id } = await tokens.create(token)

        expect(await tokens.recordFailedAttempt(id)).toBe(1)
        expect(await tokens.recordFailedAttempt(id)).toBe(2)
        expect(await tokens.find(query(token))).toMatchObject({
          id,
          attempts: 2,
        })
        expect(await tokens.recordFailedAttempt(id)).toBe(3)
        expect(await tokens.find(query(token))).toBeUndefined()
        expect(await tokens.consume(query(token))).toBeUndefined()
      })

      it('counts every parallel failed attempt', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        if (!tokens.recordFailedAttempt) {
          return ctx.skip('the tokens store has no recordFailedAttempt')
        }
        const token = newLinkToken({
          purpose: 'mfa_challenge',
          maxAttempts: RACE + 2,
        })
        const { id } = await tokens.create(token)

        const attempts = await race(() => tokens.recordFailedAttempt!(id))

        expect([...attempts].sort((a, b) => a - b)).toEqual(
          Array.from({ length: RACE }, (_, index) => index + 1)
        )
        expect(await tokens.find(query(token))).toMatchObject({
          id,
          attempts: RACE,
        })
      })

      it('replaces the payload of a token', async (ctx) => {
        const tokens = need(ctx, 'tokens')
        if (!tokens.update) return ctx.skip('the tokens store has no update')
        const token = newLinkToken({
          purpose: 'mfa_challenge',
          payload: { codeHash: 'first' },
        })
        const { id } = await tokens.create(token)

        await tokens.update(id, { codeHash: 'second', sent: 2 })

        expect(await tokens.find(query(token))).toMatchObject({
          id,
          payload: { codeHash: 'second', sent: 2 },
        })
      })
    })

    describeFeature('mfa', 'mfa store', () => {
      const newFactor = (
        overrides: Partial<NewMfaFactor> = {}
      ): NewMfaFactor => ({
        userId: user,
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

      it('creates a pending factor, listed with its user only', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const factor = newFactor()
        const sms = newFactor({
          type: 'sms',
          label: null,
          secret: null,
          phoneNumber: '+33600000000',
        })
        const { factorId } = await mfa.createFactor(factor)
        const { factorId: smsId } = await mfa.createFactor(sms)
        await mfa.createFactor(newFactor({ userId: otherUser }))

        const factors = await factorsOf(user)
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
        expect(await mfa.listFactors(uniqueId())).toEqual([])
      })

      it('returns copies of the factors', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        await mfa.createFactor(newFactor())

        const [listed] = await mfa.listFactors(user)
        listed!.primary = true
        listed!.label = 'changed'

        expect(await mfa.listFactors(user)).toMatchObject([
          { primary: false, label: 'Phone' },
        ])
      })

      it('verifies a factor, and makes it primary when asked', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const { factorId: first } = await mfa.createFactor(newFactor())
        const { factorId: second } = await mfa.createFactor(newFactor())
        const at = new Date()

        await mfa.verifyFactor(first, at, { makePrimary: true })
        await mfa.verifyFactor(second, at, { makePrimary: false })

        let factors = await factorsOf(user)
        expect(factors[first]?.verifiedAt?.getTime()).toBe(at.getTime())
        expect(factors[second]?.verifiedAt?.getTime()).toBe(at.getTime())
        expect(factors[first]?.primary).toBe(true)
        expect(factors[second]?.primary).toBe(false)

        await mfa.verifyFactor(second, at, { makePrimary: true })

        factors = await factorsOf(user)
        expect(factors[first]?.primary).toBe(false)
        expect(factors[second]?.primary).toBe(true)
      })

      it('keeps one primary factor per user', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const ids: string[] = []
        for (let index = 0; index < 3; index += 1) {
          const { factorId } = await mfa.createFactor(newFactor())
          await mfa.verifyFactor(factorId, new Date(), { makePrimary: false })
          ids.push(factorId)
        }
        const { factorId: otherId } = await mfa.createFactor(
          newFactor({ userId: otherUser })
        )
        await mfa.verifyFactor(otherId, new Date(), { makePrimary: true })

        await mfa.setPrimary(user, ids[0]!)
        await mfa.setPrimary(user, ids[2]!)

        const factors = await mfa.listFactors(user)
        expect(
          factors.filter((factor) => factor.primary).map((factor) => factor.id)
        ).toEqual([ids[2]])
        expect((await mfa.listFactors(otherUser))[0]?.primary).toBe(true)
      })

      it('keeps one primary factor through parallel changes', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const ids: string[] = []
        for (let index = 0; index < RACE; index += 1) {
          const { factorId } = await mfa.createFactor(newFactor())
          await mfa.verifyFactor(factorId, new Date(), { makePrimary: false })
          ids.push(factorId)
        }

        await race((index) => mfa.setPrimary(user, ids[index]!))

        const factors = await mfa.listFactors(user)
        expect(factors.filter((factor) => factor.primary)).toHaveLength(1)
      })

      it('deletes a factor', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const { factorId } = await mfa.createFactor(newFactor())
        const { factorId: kept } = await mfa.createFactor(newFactor())

        await mfa.deleteFactor(factorId)

        expect((await mfa.listFactors(user)).map((item) => item.id)).toEqual([
          kept,
        ])
      })

      it('records a use, and refuses a replayed time step', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const { factorId } = await mfa.createFactor(newFactor())
        const at = new Date()

        expect(await mfa.touchFactor(factorId, { lastUsedAt: at })).toBe(true)
        let [stored] = await mfa.listFactors(user)
        expect(stored?.lastUsedAt?.getTime()).toBe(at.getTime())
        expect(stored?.lastUsedStep).toBeNull()

        const later = new Date(at.getTime() + 30_000)
        expect(
          await mfa.touchFactor(factorId, {
            lastUsedAt: later,
            lastUsedStep: 10,
          })
        ).toBe(true)
        for (const step of [10, 9]) {
          expect(
            await mfa.touchFactor(factorId, {
              lastUsedAt: new Date(at.getTime() + 60_000),
              lastUsedStep: step,
            })
          ).toBe(false)
        }
        ;[stored] = await mfa.listFactors(user)
        expect(stored?.lastUsedAt?.getTime()).toBe(later.getTime())
        expect(stored?.lastUsedStep).toBe(10)

        expect(
          await mfa.touchFactor(factorId, {
            lastUsedAt: later,
            lastUsedStep: 11,
          })
        ).toBe(true)
        ;[stored] = await mfa.listFactors(user)
        expect(stored?.lastUsedStep).toBe(11)
      })

      it('lets one of parallel uses of a time step win', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        const { factorId } = await mfa.createFactor(newFactor())
        const input = { lastUsedAt: new Date(), lastUsedStep: 20 }

        const results = await race(() => mfa.touchFactor(factorId, input))

        expect(results.filter(Boolean)).toHaveLength(1)
        expect((await mfa.listFactors(user))[0]?.lastUsedStep).toBe(20)
      })

      it('replaces, uses, counts and deletes the recovery codes', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        await mfa.replaceRecoveryCodes(user, ['k1.a', 'k1.b', 'k1.c'])
        await mfa.replaceRecoveryCodes(otherUser, ['k1.a'])
        expect(await mfa.countRecoveryCodes(user)).toBe(3)

        expect(
          await mfa.useRecoveryCode(user, ['k0.b', 'k1.b'], new Date())
        ).toEqual({ remaining: 2 })
        expect(
          await mfa.useRecoveryCode(user, ['k1.b'], new Date())
        ).toBeUndefined()
        expect(
          await mfa.useRecoveryCode(user, ['k1.z'], new Date())
        ).toBeUndefined()
        expect(
          await mfa.useRecoveryCode(otherUser, ['k1.b'], new Date())
        ).toBeUndefined()
        expect(await mfa.countRecoveryCodes(user)).toBe(2)
        expect(await mfa.countRecoveryCodes(otherUser)).toBe(1)

        await mfa.replaceRecoveryCodes(user, ['k1.d', 'k1.e'])
        expect(await mfa.countRecoveryCodes(user)).toBe(2)
        expect(
          await mfa.useRecoveryCode(user, ['k1.a'], new Date())
        ).toBeUndefined()
        expect(await mfa.useRecoveryCode(user, ['k1.e'], new Date())).toEqual({
          remaining: 1,
        })

        await mfa.deleteRecoveryCodes(user)
        expect(await mfa.countRecoveryCodes(user)).toBe(0)
        expect(await mfa.countRecoveryCodes(otherUser)).toBe(1)
      })

      it('lets one of parallel uses of a recovery code win', async (ctx) => {
        const mfa = need(ctx, 'mfa')
        await mfa.replaceRecoveryCodes(user, ['k1.a', 'k1.b'])

        const results = await race(() =>
          mfa.useRecoveryCode(user, ['k1.a'], new Date())
        )

        expect(results.filter(Boolean)).toEqual([{ remaining: 1 }])
        expect(await mfa.countRecoveryCodes(user)).toBe(1)
      })
    })

    describeFeature('trustedDevices', 'trustedDevices store', () => {
      const newDevice = (
        overrides: { userId?: string; expiresAt?: Date } = {}
      ) => ({
        userId: user,
        tokenHash: `hash-${crypto.randomUUID()}`,
        label: 'Firefox on macOS',
        expiresAt: new Date(Date.now() + DAY),
        meta: META,
        ...overrides,
      })

      it('finds a valid device of the user only', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        const device = newDevice()
        const { id } = await devices.create(device)
        const at = new Date()
        const find = (overrides: object = {}) =>
          devices.findValid({
            userId: device.userId,
            tokenHash: device.tokenHash,
            at,
            ...overrides,
          })

        expect(await find()).toEqual({ id })
        expect(await find({ userId: otherUser })).toBeUndefined()
        expect(await find({ tokenHash: 'hash-unknown' })).toBeUndefined()
        expect(
          await find({ at: new Date(device.expiresAt.getTime() + 1000) })
        ).toBeUndefined()

        await devices.revoke(id, new Date())
        expect(await find()).toBeUndefined()
      })

      it('lists the active devices of a user, newest first', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        const { id: olderId } = await devices.create(newDevice())
        await tick()
        const newer = newDevice()
        const { id: newerId } = await devices.create(newer)
        await devices.create(
          newDevice({ expiresAt: new Date(Date.now() - 1000) })
        )
        const { id: revokedId } = await devices.create(newDevice())
        await devices.revoke(revokedId, new Date())
        await devices.create(newDevice({ userId: otherUser }))

        const list = await devices.list(user)

        expect(list.map((device) => device.id)).toEqual([newerId, olderId])
        expect(list[0]).toEqual({
          id: newerId,
          userId: user,
          label: newer.label,
          createdAt: expect.any(Date),
          expiresAt: expect.any(Date),
        })
        expect(list[0]?.expiresAt.getTime()).toBe(newer.expiresAt.getTime())
      })

      it('revokes a device once', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        const { id } = await devices.create(newDevice())

        expect(await devices.revoke(id, new Date())).toBe(true)
        expect(await devices.revoke(id, new Date())).toBe(false)
      })

      it('revokes a device once, through parallel calls', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        const { id } = await devices.create(newDevice())

        const results = await race(() => devices.revoke(id, new Date()))

        expect(results.filter(Boolean)).toHaveLength(1)
      })

      it('revokes the active devices of a user, and counts them', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        await devices.create(newDevice())
        await devices.create(newDevice())
        const { id: revokedId } = await devices.create(newDevice())
        await devices.revoke(revokedId, new Date())
        await devices.create(newDevice({ userId: otherUser }))

        expect(await devices.revokeAll(user, new Date())).toBe(2)
        expect(await devices.list(user)).toEqual([])
        expect(await devices.list(otherUser)).toHaveLength(1)
        expect(await devices.revokeAll(user, new Date())).toBe(0)
      })

      it('counts each device once, through parallel revocations of a user', async (ctx) => {
        const devices = need(ctx, 'trustedDevices')
        for (let index = 0; index < 3; index += 1) {
          await devices.create(newDevice())
        }

        const counts = await race(() => devices.revokeAll(user, new Date()))

        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(3)
        expect(await devices.list(user)).toEqual([])
      })
    })

    describeFeature('passkeys', 'passkeys store', () => {
      const newPasskey = (userId = user): NewPasskey => ({
        userId,
        credentialId: `cred-${crypto.randomUUID()}`,
        publicKey: 'pQECAyYgASFYIA',
        counter: 0,
        transports: ['internal', 'hybrid'],
        deviceType: 'multiDevice',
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

      it('stores a passkey and finds it by credential ID', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const input = newPasskey()

        const id = await createPasskey(passkeys, input)

        expect(await passkeys.findByCredentialId(input.credentialId)).toEqual({
          ...input,
          id,
          createdAt: expect.any(Date),
          lastUsedAt: null,
        })
        expect(
          await passkeys.findByCredentialId('cred-unknown')
        ).toBeUndefined()
      })

      it('refuses a credential ID already stored', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const input = newPasskey()
        await passkeys.create(input)

        expect(await passkeys.create(newPasskey())).not.toBe('taken')
        expect(
          await passkeys.create({
            ...newPasskey(otherUser),
            credentialId: input.credentialId,
          })
        ).toBe('taken')
      })

      it('stores one of parallel creations of a credential ID', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const input = newPasskey()

        const results = await race((index) =>
          passkeys.create({
            ...newPasskey(index % 2 ? otherUser : user),
            credentialId: input.credentialId,
          })
        )

        const created = results.filter((result) => result !== 'taken')
        expect(created).toHaveLength(1)
        expect(results.filter((result) => result === 'taken')).toHaveLength(
          RACE - 1
        )
        expect(
          (await passkeys.findByCredentialId(input.credentialId))?.id
        ).toBe(created[0]?.id)
      })

      it('lists the passkeys of a user, oldest first', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const first = newPasskey()
        const olderId = await createPasskey(passkeys, first)
        await tick()
        const newerId = await createPasskey(passkeys, newPasskey())
        await passkeys.create(newPasskey(otherUser))

        const list = await passkeys.list(user)

        expect(list.map((passkey) => passkey.id)).toEqual([olderId, newerId])
        expect(list[0]).toMatchObject({
          userId: user,
          credentialId: first.credentialId,
        })
        expect(await passkeys.list(otherUser)).toHaveLength(1)
        expect(await passkeys.list(uniqueId())).toEqual([])
      })

      it('records the usage of a passkey', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const input = newPasskey()
        const id = await createPasskey(passkeys, input)
        const lastUsedAt = new Date(Date.now() + 1000)

        await passkeys.updateUsage(id, {
          counter: 7,
          lastUsedAt,
          backedUp: false,
        })

        const found = await passkeys.findByCredentialId(input.credentialId)
        expect(found?.counter).toBe(7)
        expect(found?.backedUp).toBe(false)
        expect(found?.lastUsedAt?.getTime()).toBe(lastUsedAt.getTime())
      })

      it('renames and deletes a passkey', async (ctx) => {
        const passkeys = need(ctx, 'passkeys')
        const input = newPasskey()
        const id = await createPasskey(passkeys, input)

        await passkeys.rename(id, 'YubiKey')
        expect(
          (await passkeys.findByCredentialId(input.credentialId))?.name
        ).toBe('YubiKey')

        await passkeys.delete(id)
        expect(
          await passkeys.findByCredentialId(input.credentialId)
        ).toBeUndefined()
        expect(await passkeys.list(user)).toEqual([])
      })
    })

    describeFeature('identities', 'identities store', () => {
      const newIdentity = (userId = user): NewIdentity => ({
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

      it('stores an identity and finds it by provider and subject', async (ctx) => {
        const identities = need(ctx, 'identities')
        const input = newIdentity()

        const id = await createIdentity(identities, input)

        expect(
          await identities.find({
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
          await identities.find({
            provider: input.provider,
            subject: 'sub-unknown',
          })
        ).toBeUndefined()
      })

      it('refuses a provider account already linked', async (ctx) => {
        const identities = need(ctx, 'identities')
        const input = newIdentity()
        await identities.create(input)

        expect(await identities.create({ ...input })).toBe('taken')
        expect(
          await identities.create({
            ...newIdentity(otherUser),
            subject: input.subject,
          })
        ).toBe('taken')
        expect(
          await identities.create({
            ...newIdentity(),
            provider: 'github',
            subject: input.subject,
          })
        ).not.toBe('taken')
      })

      it('links a provider account to one of parallel creations', async (ctx) => {
        const identities = need(ctx, 'identities')
        const input = newIdentity()

        const results = await race((index) =>
          identities.create({
            ...newIdentity(index % 2 ? otherUser : user),
            subject: input.subject,
          })
        )

        const created = results.filter((result) => result !== 'taken')
        expect(created).toHaveLength(1)
        expect(results.filter((result) => result === 'taken')).toHaveLength(
          RACE - 1
        )
        expect(
          (
            await identities.find({
              provider: input.provider,
              subject: input.subject,
            })
          )?.id
        ).toBe(created[0]?.id)
      })

      it('lists the identities of a user, oldest first', async (ctx) => {
        const identities = need(ctx, 'identities')
        const first = newIdentity()
        const olderId = await createIdentity(identities, first)
        await tick()
        const newerId = await createIdentity(identities, {
          ...newIdentity(),
          provider: 'github',
        })
        await identities.create(newIdentity(otherUser))

        const list = await identities.listByUser(user)

        expect(list.map((identity) => identity.id)).toEqual([olderId, newerId])
        expect(list[0]).toMatchObject({ userId: user, subject: first.subject })
        expect(await identities.listByUser(otherUser)).toHaveLength(1)
        expect(await identities.listByUser(uniqueId())).toEqual([])
      })

      it('records a login, with or without tokens', async (ctx) => {
        const identities = need(ctx, 'identities')
        const input = newIdentity()
        const id = await createIdentity(identities, input)
        const key = { provider: input.provider, subject: input.subject }
        const lastUsedAt = new Date(Date.now() + 1000)

        await identities.update(id, {
          lastUsedAt,
          email: 'ada@new.example.com',
        })
        let found = await identities.find(key)
        expect(found?.lastUsedAt?.getTime()).toBe(lastUsedAt.getTime())
        expect(found?.email).toBe('ada@new.example.com')
        expect(found?.tokens).toBe('sealed-tokens')

        await identities.update(id, { lastUsedAt, email: null, tokens: null })
        found = await identities.find(key)
        expect(found?.email).toBeNull()
        expect(found?.tokens).toBeNull()

        await identities.update(id, {
          lastUsedAt,
          email: null,
          tokens: 'sealed-new',
        })
        expect((await identities.find(key))?.tokens).toBe('sealed-new')
      })

      it('deletes an identity', async (ctx) => {
        const identities = need(ctx, 'identities')
        const input = newIdentity()
        const id = await createIdentity(identities, input)

        await identities.delete(id)

        expect(
          await identities.find({
            provider: input.provider,
            subject: input.subject,
          })
        ).toBeUndefined()
        expect(await identities.listByUser(user)).toEqual([])
      })
    })

    describe('transactions and events', () => {
      itFeature('transaction')(
        'runs fn with a provider and returns its result',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)
          const token = newToken()

          const result = await transaction(async (tx) => {
            await tx.storeRefreshToken(token)
            return 'done'
          })

          expect(result).toBe('done')
          expect(await provider.findRefreshToken(token.tokenHash)).toBeDefined()
        }
      )

      itFeature('transaction')(
        'discards the writes of a failed fn',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)
          const token = newToken()

          await expect(
            transaction(async (tx) => {
              await tx.storeRefreshToken(token)
              throw new Error('rollback')
            })
          ).rejects.toThrow('rollback')

          expect(
            await provider.findRefreshToken(token.tokenHash)
          ).toBeUndefined()
        }
      )

      /**
       * Writes a row in every store of `tx`. Returns the stores written,
       * and a reader of the stores where the rows are found.
       */
      const writeEveryStore = async (tx: DataProvider): Promise<StoreRows> => {
        const id = crypto.randomUUID()
        const now = new Date()
        const token = newToken()
        const written = ['refreshTokens']
        await tx.storeRefreshToken(token)
        if (tx.sessions) {
          await tx.sessions.create({
            id: `sid-${id}`,
            userId: user,
            clientId: undefined,
            method: 'password',
            amr: ['pwd'],
            createdAt: now,
            lastActiveAt: now,
            expiresAt: undefined,
            mfaVerifiedAt: undefined,
            actor: undefined,
            ipAddress: META.ipAddress,
            userAgent: META.userAgent,
          })
          written.push('sessions')
        }
        const linkToken = {
          tokenHash: `hash-${id}`,
          purpose: 'email_verification',
          at: now,
        } as const
        if (tx.tokens) {
          await tx.tokens.create({
            purpose: linkToken.purpose,
            tokenHash: linkToken.tokenHash,
            userId: user,
            identifier: 'conformance@example.com',
            scope: null,
            payload: {},
            expiresAt: new Date(now.getTime() + 60_000),
            maxAttempts: 1,
          })
          written.push('tokens')
        }
        const email = uniqueEmail()
        if (tx.users?.create && tx.users.findByEmail) {
          await tx.users.create(
            {
              email,
              passwordHash: null,
              emailVerified: true,
              method: 'password',
              extra: {},
            },
            META
          )
          written.push('users')
        }
        const factor = await tx.mfa?.createFactor({
          userId: user,
          type: 'totp',
          label: 'Phone',
          secret: 'sealed-secret',
          phoneNumber: null,
        })
        if (factor) written.push('mfa')
        const deviceHash = `hash-device-${id}`
        if (tx.trustedDevices) {
          await tx.trustedDevices.create({
            userId: user,
            tokenHash: deviceHash,
            label: 'Firefox on macOS',
            expiresAt: new Date(now.getTime() + DAY),
            meta: META,
          })
          written.push('trustedDevices')
        }
        const credentialId = `cred-${id}`
        if (tx.passkeys) {
          await tx.passkeys.create({
            userId: user,
            credentialId,
            publicKey: 'pQECAyYgASFYIA',
            counter: 0,
            transports: ['internal'],
            deviceType: 'multiDevice',
            backedUp: true,
            name: 'MacBook',
            aaguid: '00000000-0000-0000-0000-000000000000',
          })
          written.push('passkeys')
        }
        const identity = { provider: 'google', subject: `sub-${id}` }
        if (tx.identities) {
          await tx.identities.create({
            ...identity,
            userId: user,
            email: null,
            tokens: null,
          })
          written.push('identities')
        }

        const read = async (reader: DataProvider) => {
          const found = await Promise.all([
            reader.findRefreshToken(token.tokenHash),
            reader.sessions?.find(`sid-${id}`),
            reader.tokens?.find(linkToken),
            reader.users?.findByEmail?.(email),
            reader.mfa
              ?.listFactors(user)
              .then((factors) =>
                factors.find((item) => item.id === factor?.factorId)
              ),
            reader.trustedDevices?.findValid({
              userId: user,
              tokenHash: deviceHash,
              at: now,
            }),
            reader.passkeys?.findByCredentialId(credentialId),
            reader.identities?.find(identity),
          ])
          const stores = [
            'refreshTokens',
            'sessions',
            'tokens',
            'users',
            'mfa',
            'trustedDevices',
            'passkeys',
            'identities',
          ]
          return stores.filter((_, index) => found[index] !== undefined)
        }
        return { written, read }
      }

      itFeature('transaction')(
        'writes in every store of the provider it gives',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)

          const { written, read } = await transaction(async (tx) => {
            const rows = await writeEveryStore(tx)
            expect(await rows.read(tx)).toEqual(rows.written)
            return rows
          })

          expect(await read(provider)).toEqual(written)
        }
      )

      itFeature('transaction')(
        'discards the writes of a failed fn in every store',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)
          let rows: StoreRows | undefined

          await expect(
            transaction(async (tx) => {
              rows = await writeEveryStore(tx)
              expect(await rows.read(tx)).toEqual(rows.written)
              throw new Error('rollback')
            })
          ).rejects.toThrow('rollback')

          expect(rows?.written.length).toBeGreaterThan(1)
          expect(await rows?.read(provider)).toEqual([])
        }
      )

      /** A link token of the main user, stored outside any transaction. */
      const storeLinkToken = async (ctx: TestContext, maxAttempts: number) => {
        const tokens = need(ctx, 'tokens')
        const token = {
          purpose: 'mfa_challenge',
          tokenHash: `hash-${crypto.randomUUID()}`,
          at: new Date(),
        } as const
        const { id } = await tokens.create({
          purpose: token.purpose,
          tokenHash: token.tokenHash,
          userId: user,
          identifier: null,
          scope: null,
          payload: {},
          expiresAt: new Date(Date.now() + 60_000),
          maxAttempts,
        })
        return { tokens, id, query: token }
      }

      itFeature('transaction')(
        'keeps the count of parallel transactions that read then write',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)
          const { tokens, id, query } = await storeLinkToken(ctx, RACE + 2)
          if (!tokens.recordFailedAttempt) {
            return ctx.skip('the tokens store has no recordFailedAttempt')
          }

          // A wrong code: the challenge is read, then its attempt counted.
          const attempts = await race(() =>
            transaction(async (tx) => {
              const found = await tx.tokens!.find(query)
              if (!found) throw new Error('describeDataProvider(): token lost')
              return tx.tokens!.recordFailedAttempt!(found.id)
            })
          )

          expect([...attempts].sort((a, b) => a - b)).toEqual(
            Array.from({ length: RACE }, (_, index) => index + 1)
          )
          expect(await tokens.find(query)).toMatchObject({
            id,
            attempts: RACE,
          })
        }
      )

      itFeature('transaction')(
        'lets one of parallel transactions consume a token',
        async (ctx) => {
          const transaction = need(ctx, 'transaction').bind(provider)
          const { tokens, query } = await storeLinkToken(ctx, 1)

          // A link: the token is read, checked, then consumed.
          const consumed = await race(() =>
            transaction(async (tx) => {
              const found = await tx.tokens!.find(query)
              return found ? tx.tokens!.consume(query) : undefined
            })
          )

          expect(consumed.filter(Boolean)).toHaveLength(1)
          expect(await tokens.find(query)).toBeUndefined()
        }
      )

      itFeature('recordEvent')(
        'records events, inside a transaction when supported',
        async (ctx) => {
          const recordEvent = need(ctx, 'recordEvent').bind(provider)
          const event = {
            type: 'session.revoked',
            occurredAt: new Date(),
            userId: user,
            sessionId: `sid-${crypto.randomUUID()}`,
            reason: 'logout',
          } as const

          if (!provider.transaction) {
            await recordEvent(event)
            return
          }
          await provider.transaction(async (tx) => {
            if (!tx.recordEvent) {
              throw new Error(
                'describeDataProvider(): the provider of transaction() has no recordEvent() method.'
              )
            }
            await tx.recordEvent(event)
          })
        }
      )
    })
  })
}
