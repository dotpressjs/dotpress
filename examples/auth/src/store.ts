import { randomUUID } from 'node:crypto'
import type {
  AccountStatus,
  AuthAccount,
  DataProvider,
  RefreshTokenData,
  StoredVerificationToken,
  VerificationTokenQuery,
} from '@dotpress/auth'

export type Role = 'user' | 'admin'

export interface User {
  id: string
  /** Login identifier: trimmed and lowercase, unique. */
  email: string
  emailVerified: boolean
  /** `unverified` until the email is verified: the login is refused. */
  status: AccountStatus
  role: Role
  /** bcrypt hash, never returned by the API; `null` without password. */
  passwordHash: string | null
  createdAt: string
}

/** A link sent by email, stored by the hash of its token. */
interface VerificationToken extends StoredVerificationToken {
  /** Consumed, or invalidated by a newer token. */
  consumedAt: Date | null
}

/** Addresses are compared without letter case and surrounding spaces. */
const normalize = (email: string) => email.trim().toLowerCase()

/** What the authentication flows read of an account. */
const toAccount = (user: User): AuthAccount => ({
  userId: user.id,
  email: user.email,
  emailVerified: user.emailVerified,
  status: user.status,
  hasPassword: user.passwordHash !== null,
  passwordHash: user.passwordHash,
})

/**
 * In-memory storage of the users, the refresh tokens and the links sent by
 * email, to replace with your database: one map per table, and each method
 * of `dataProvider` maps to one query.
 */
export const createStore = () => {
  const users = new Map<string, User>()
  // Refresh tokens by hash: the tokens themselves are never stored.
  const refreshTokens = new Map<string, RefreshTokenData>()
  // Links sent by email (verification, password reset, email change), by id.
  const verificationTokens = new Map<string, VerificationToken>()

  const findByEmail = (email: string) =>
    [...users.values()].find((user) => user.email === normalize(email))

  const insertUser = (input: {
    email: string
    passwordHash: string | null
    emailVerified: boolean
    role?: Role
  }): User => {
    // A unique constraint on the email column, in a database.
    if (findByEmail(input.email)) {
      throw new Error(`${input.email} is already taken.`)
    }
    const user: User = {
      id: randomUUID(),
      email: normalize(input.email),
      emailVerified: input.emailVerified,
      status: input.emailVerified ? 'active' : 'unverified',
      role: input.role ?? 'user',
      passwordHash: input.passwordHash,
      createdAt: new Date().toISOString(),
    }
    users.set(user.id, user)
    return user
  }

  const revokeWhere = (matches: (token: RefreshTokenData) => boolean) => {
    for (const token of refreshTokens.values()) {
      if (matches(token) && !token.revokedAt) token.revokedAt = new Date()
    }
  }

  /** A valid link: neither consumed nor expired, attempts left. */
  const findValidToken = ({ tokenHash, purpose, at }: VerificationTokenQuery) =>
    [...verificationTokens.values()].find(
      (token) =>
        token.tokenHash === tokenHash &&
        token.purpose === purpose &&
        token.consumedAt === null &&
        token.expiresAt > at &&
        token.attempts < token.maxAttempts
    )

  /** What `@dotpress/auth` reads and writes. */
  const dataProvider: DataProvider = {
    storeRefreshToken: async ({
      tokenHash,
      userId,
      accessTokenId,
      sessionId,
      expiresAt,
    }) => {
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
    findRefreshToken: async (tokenHash) => refreshTokens.get(tokenHash),
    markRefreshTokenAsUsed: async (tokenHash, usedAt) => {
      const token = refreshTokens.get(tokenHash)
      if (token) Object.assign(token, { isUsed: true, usedAt })
    },
    // Every session of a user (logout of every device, password change).
    revokeUserTokens: async (userId) =>
      revokeWhere((token) => token.userId === userId),
    // One session: the refresh tokens rotated from the same login.
    revokeSessionTokens: async (sessionId) =>
      revokeWhere((token) => token.sessionId === sessionId),
    // Optional: the access tokens of a revoked session stop working at
    // once, instead of at their expiry (15 minutes). A revoked session has
    // revoked refresh tokens: no other storage needed.
    isSessionRevoked: async (sessionId) =>
      [...refreshTokens.values()].some(
        (token) => token.sessionId === sessionId && token.revokedAt
      ),
    // Called on every authenticated request: the public profile, becoming
    // ctx.user. Return undefined for a deleted or disabled account.
    findUserById: async (userId) => {
      const user = users.get(userId)
      return user && { id: user.id, email: user.email, roles: [user.role] }
    },
    // Called at login: the `username` field of the login carries the email.
    findUserIdentifiers: async (username) => {
      const user = findByEmail(username)
      return (
        user && {
          userId: user.id,
          passwordHash: user.passwordHash,
          role: user.role,
          email: user.email,
        }
      )
    },
    // Optional: upgrades the hashes at login, after a change of the
    // password hasher or of its cost.
    updatePasswordHash: async (userId, passwordHash) => {
      const user = users.get(userId)
      if (user) user.passwordHash = passwordHash
    },

    // Accounts: sign-up, email verification and change, password reset and
    // change. findAccount() also gives the status checked at login.
    users: {
      findAccount: async (userId) => {
        const user = users.get(userId)
        return user && toAccount(user)
      },
      findByEmail: async (email) => {
        const user = findByEmail(email)
        return user && toAccount(user)
      },
      create: async ({ email, passwordHash, emailVerified }) => ({
        userId: insertUser({ email, passwordHash, emailVerified }).id,
      }),
      markEmailVerified: async (userId) => {
        const user = users.get(userId)
        if (!user) return
        user.emailVerified = true
        if (user.status === 'unverified') user.status = 'active'
      },
      setPasswordHash: async (userId, passwordHash) => {
        const user = users.get(userId)
        if (user) user.passwordHash = passwordHash
      },
      // A unique constraint on the email column, in a database: 'taken'
      // when another account got the address since the change was asked.
      setEmail: async (userId, email) => {
        const owner = findByEmail(email)
        if (owner && owner.id !== userId) return 'taken'
        const user = users.get(userId)
        if (user) {
          user.email = normalize(email)
          user.emailVerified = true
          if (user.status === 'unverified') user.status = 'active'
        }
        return 'updated'
      },
    },

    // The links sent by email, used once.
    tokens: {
      // A new link invalidates the previous ones of the same purpose.
      create: async (input) => {
        const now = new Date()
        for (const token of verificationTokens.values()) {
          if (
            token.purpose === input.purpose &&
            token.userId === input.userId &&
            token.scope === input.scope
          ) {
            token.consumedAt ??= now
          }
        }
        const id = randomUUID()
        verificationTokens.set(id, {
          ...input,
          id,
          attempts: 0,
          createdAt: now,
          consumedAt: null,
        })
        return { id }
      },
      find: async (query) => {
        const token = findValidToken(query)
        return token && { ...token }
      },
      // `UPDATE … SET consumed_at = $at WHERE … AND consumed_at IS NULL` in
      // a database: of two parallel consumptions, one wins.
      consume: async (query) => {
        const token = findValidToken(query)
        if (!token) return undefined
        token.consumedAt = query.at
        return { ...token }
      },
      invalidate: async ({ userId, purposes, at }) => {
        for (const token of verificationTokens.values()) {
          if (token.userId === userId && purposes.includes(token.purpose)) {
            token.consumedAt ??= at
          }
        }
      },
    },
  }

  return {
    dataProvider,
    users: {
      /** Creates an account directly: an administrator, a test user. */
      create: async (input: {
        email: string
        passwordHash: string
        role?: Role
        emailVerified?: boolean
      }) =>
        insertUser({ ...input, emailVerified: input.emailVerified ?? true }),
      list: async () => [...users.values()],
    },
  }
}

export type Store = ReturnType<typeof createStore>
