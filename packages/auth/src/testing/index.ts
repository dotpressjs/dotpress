import type { AuthEvent } from '../core/events.js'
import type {
  AccountStatus,
  AuthUser,
  DataProvider,
  RefreshTokenData,
  SessionStore,
  StoredSession,
  UserStore,
} from '../types.js'

/** A user of the memory data provider. */
export interface MemoryUser {
  id: string
  /** Login identifier: `findUserIdentifiers()` looks it up. */
  username: string
  /** `null` for an account without password (SSO). */
  passwordHash?: string | null
  role?: string
  /** Read by the account gate. Defaults to `active`. */
  status?: AccountStatus
  email?: string
  emailVerified?: boolean
  /** Other fields, returned by `findUserById()`. */
  [field: string]: unknown
}

export interface MemoryDataProviderOptions {
  users?: readonly MemoryUser[]
}

/** Tables of the memory data provider, for the assertions of tests. */
export interface MemoryTables {
  users: Map<string, MemoryUser>
  /** Refresh tokens by hash. */
  refreshTokens: Map<string, RefreshTokenData>
  /** Session records by id. */
  sessions: Map<string, StoredSession>
}

/** The memory data provider, with its tables. */
export interface MemoryDataProvider extends DataProvider {
  users: Required<UserStore>
  sessions: SessionStore
  readonly tables: MemoryTables
  /** Events stored by `recordEvent()`, committed ones only. */
  readonly events: AuthEvent[]
}

const OPTIONS = ['users'] satisfies (keyof MemoryDataProviderOptions)[]

const copyTables = (tables: MemoryTables): MemoryTables => ({
  users: new Map([...tables.users].map(([id, user]) => [id, { ...user }])),
  refreshTokens: new Map(
    [...tables.refreshTokens].map(([hash, token]) => [hash, { ...token }])
  ),
  sessions: new Map(
    [...tables.sessions].map(([id, session]) => [id, { ...session }])
  ),
})

const isActive = (session: StoredSession, now: number) =>
  !session.revokedAt &&
  (session.expiresAt === undefined || session.expiresAt.getTime() > now)

/**
 * A complete data provider in memory, for tests and prototypes: every
 * method, `isSessionRevoked()`, the `users.findAccount()` and `sessions`
 * stores, `transaction()` (rolled back on error, not isolated from
 * concurrent steps) and `recordEvent()`. Data is lost when the process
 * stops.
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

  const tables: MemoryTables = {
    users: new Map((options.users ?? []).map((user) => [user.id, { ...user }])),
    refreshTokens: new Map(),
    sessions: new Map(),
  }
  const events: AuthEvent[] = []

  const provider: MemoryDataProvider = {
    tables,
    events,

    async storeRefreshToken({
      tokenHash,
      userId,
      accessTokenId,
      sessionId,
      expiresAt,
    }) {
      tables.refreshTokens.set(tokenHash, {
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
      const token = tables.refreshTokens.get(tokenHash)
      return token && { ...token }
    },

    async markRefreshTokenAsUsed(tokenHash, usedAt) {
      const token = tables.refreshTokens.get(tokenHash)
      if (token) {
        token.isUsed = true
        token.usedAt = usedAt
      }
    },

    async revokeUserTokens(userId) {
      const now = new Date()
      for (const token of tables.refreshTokens.values()) {
        if (token.userId === userId) token.revokedAt ??= now
      }
    },

    async revokeSessionTokens(sessionId) {
      const now = new Date()
      for (const token of tables.refreshTokens.values()) {
        if (token.sessionId === sessionId) token.revokedAt ??= now
      }
    },

    async isSessionRevoked(sessionId) {
      return [...tables.refreshTokens.values()].some(
        (token) => token.sessionId === sessionId && token.revokedAt
      )
    },

    async findUserById(userId) {
      const stored = tables.users.get(userId)
      if (!stored) return undefined
      const user: Partial<MemoryUser> = { ...stored }
      delete user.passwordHash
      // The fields of AuthUser are the app's (module augmentation): the
      // stored user carries them.
      return user as unknown as AuthUser
    },

    async findUserIdentifiers(username) {
      const user = [...tables.users.values()].find(
        (item) => item.username === username
      )
      return (
        user && {
          userId: user.id,
          passwordHash: user.passwordHash ?? null,
          role: user.role,
          status: user.status ?? 'active',
          email: user.email,
        }
      )
    },

    async updatePasswordHash(userId, passwordHash) {
      const user = tables.users.get(userId)
      if (user) user.passwordHash = passwordHash
    },

    users: {
      async findAccount(userId) {
        const user = tables.users.get(userId)
        return (
          user && {
            userId: user.id,
            email: user.email,
            emailVerified: user.emailVerified ?? false,
            status: user.status ?? 'active',
            hasPassword: Boolean(user.passwordHash),
            passwordHash: user.passwordHash ?? null,
          }
        )
      },
    },

    sessions: {
      async create(session) {
        tables.sessions.set(session.id, {
          ...session,
          reauthenticatedAt: undefined,
          revokedAt: undefined,
          revokedReason: undefined,
        })
      },

      async find(sessionId) {
        const session = tables.sessions.get(sessionId)
        return session && { ...session }
      },

      async listByUser(userId) {
        const now = Date.now()
        return [...tables.sessions.values()]
          .filter(
            (session) => session.userId === userId && isActive(session, now)
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map((session) => ({ ...session }))
      },

      async update(sessionId, patch) {
        const session = tables.sessions.get(sessionId)
        if (session) Object.assign(session, patch)
      },

      async revoke(sessionId, reason, at) {
        const session = tables.sessions.get(sessionId)
        if (!session || session.revokedAt) return false
        session.revokedAt = at
        session.revokedReason = reason
        return true
      },

      async revokeByUser(userId, reason, at, { exceptSessionId } = {}) {
        const now = at.getTime()
        const revoked: string[] = []
        for (const session of tables.sessions.values()) {
          if (
            session.userId === userId &&
            session.id !== exceptSessionId &&
            isActive(session, now)
          ) {
            session.revokedAt = at
            session.revokedReason = reason
            revoked.push(session.id)
          }
        }
        return revoked
      },
    },

    async recordEvent(event) {
      events.push(event)
    },

    // The tables are restored when `fn` fails: the writes of the step,
    // its events included, are discarded together.
    // `fn` gets the provider the method is called on: a copy without some
    // stores keeps them out of the step.
    async transaction(this: DataProvider, fn) {
      const saved = copyTables(tables)
      const savedEvents = events.length
      try {
        return await fn(this)
      } catch (error) {
        const restored = saved
        for (const name of ['users', 'refreshTokens', 'sessions'] as const) {
          const table = tables[name] as Map<string, unknown>
          table.clear()
          for (const [key, value] of restored[name]) table.set(key, value)
        }
        events.length = savedEvents
        throw error
      }
    },
  }
  return provider
}
