import type { AuthEvent } from '../core/events.js'
import type { AuthUser, DataProvider, RefreshTokenData } from '../types.js'

/** A user of the memory data provider. */
export interface MemoryUser {
  id: string
  /** Login identifier: `findUserIdentifiers()` looks it up. */
  username: string
  /** `null` for an account without password (SSO). */
  passwordHash?: string | null
  role?: string
  /** Other fields, returned by `findUserById()`. */
  [field: string]: unknown
}

export interface MemoryDataProviderOptions {
  users?: readonly MemoryUser[]
}

/** The memory data provider, with its tables for the assertions. */
export interface MemoryDataProvider extends DataProvider {
  readonly users: Map<string, MemoryUser>
  /** Refresh tokens by hash. */
  readonly refreshTokens: Map<string, RefreshTokenData>
  /** Events stored by `recordEvent()`, committed ones only. */
  readonly events: AuthEvent[]
}

const OPTIONS = ['users'] satisfies (keyof MemoryDataProviderOptions)[]

const cloneToken = (token: RefreshTokenData): RefreshTokenData => ({ ...token })

/**
 * A complete data provider in memory, for tests and prototypes: every
 * method, `isSessionRevoked()`, `transaction()` (rolled back on error, not
 * isolated from concurrent steps) and `recordEvent()`. Data is lost when
 * the process stops.
 *
 * @example
 * const dataProvider = createMemoryDataProvider({
 *   users: [{ id: 'u1', username: 'ada', passwordHash: await hashPassword('secret') }],
 * })
 */
export const createMemoryDataProvider = (
  options: MemoryDataProviderOptions = {}
): MemoryDataProvider => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(
      'createMemoryDataProvider(): expected an object of options.'
    )
  }
  for (const key of Object.keys(options)) {
    if (!(OPTIONS as string[]).includes(key)) {
      throw new TypeError(
        `createMemoryDataProvider(): unknown option "${key}".`
      )
    }
  }

  const users = new Map(
    (options.users ?? []).map((user) => [user.id, { ...user }])
  )
  const refreshTokens = new Map<string, RefreshTokenData>()
  const events: AuthEvent[] = []

  const provider: MemoryDataProvider = {
    users,
    refreshTokens,
    events,

    async storeRefreshToken({
      tokenHash,
      userId,
      accessTokenId,
      sessionId,
      expiresAt,
    }) {
      refreshTokens.set(tokenHash, {
        userId,
        accessTokenId,
        sessionId,
        expiresAt,
        isUsed: false,
        usedAt: null,
        revokedAt: null,
      })
    },

    async findRefreshToken(tokenHash) {
      const token = refreshTokens.get(tokenHash)
      return token && cloneToken(token)
    },

    async markRefreshTokenAsUsed(tokenHash, usedAt) {
      const token = refreshTokens.get(tokenHash)
      if (token) {
        token.isUsed = true
        token.usedAt = usedAt
      }
    },

    async revokeUserTokens(userId) {
      const now = new Date()
      for (const token of refreshTokens.values()) {
        if (token.userId === userId) token.revokedAt ??= now
      }
    },

    async revokeSessionTokens(sessionId) {
      const now = new Date()
      for (const token of refreshTokens.values()) {
        if (token.sessionId === sessionId) token.revokedAt ??= now
      }
    },

    async isSessionRevoked(sessionId) {
      return [...refreshTokens.values()].some(
        (token) => token.sessionId === sessionId && token.revokedAt
      )
    },

    async findUserById(userId) {
      const stored = users.get(userId)
      if (!stored) return undefined
      const user: Partial<MemoryUser> = { ...stored }
      delete user.passwordHash
      // The fields of AuthUser are the app's (module augmentation): the
      // stored user carries them.
      return user as unknown as AuthUser
    },

    async findUserIdentifiers(username) {
      const user = [...users.values()].find(
        (item) => item.username === username
      )
      return (
        user && {
          userId: user.id,
          passwordHash: user.passwordHash ?? null,
          role: user.role,
        }
      )
    },

    async updatePasswordHash(userId, passwordHash) {
      const user = users.get(userId)
      if (user) user.passwordHash = passwordHash
    },

    async recordEvent(event) {
      events.push(event)
    },

    // The tables are restored when `fn` fails: the writes of the step,
    // its events included, are discarded together.
    async transaction(fn) {
      const saved = {
        users: new Map([...users].map(([id, user]) => [id, { ...user }])),
        refreshTokens: new Map(
          [...refreshTokens].map(([hash, token]) => [hash, cloneToken(token)])
        ),
        events: events.length,
      }
      try {
        return await fn(provider)
      } catch (error) {
        users.clear()
        for (const [id, user] of saved.users) users.set(id, user)
        refreshTokens.clear()
        for (const [hash, token] of saved.refreshTokens) {
          refreshTokens.set(hash, token)
        }
        events.length = saved.events
        throw error
      }
    },
  }
  return provider
}
