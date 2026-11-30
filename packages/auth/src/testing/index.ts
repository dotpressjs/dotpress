import type {
  AuthMessage,
  AuthMessageType,
  MessagesOptions,
  StoredVerificationToken,
  VerificationTokenQuery,
  VerificationTokenStore,
} from '../accounts/types.js'
import type { AuthEvent } from '../core/events.js'
import type {
  AccountStatus,
  AuthAccount,
  AuthUser,
  DataProvider,
  RefreshTokenData,
  SessionStore,
  StoredSession,
  UserStore,
} from '../types.js'
import type {
  MfaFactor,
  MfaStore,
  TrustedDevice,
  TrustedDeviceStore,
} from '../mfa/types.js'
import { totpAt } from '../mfa/totp.js'
import type { PasskeyStore, StoredPasskey } from '../passkeys/types.js'
import type { IdentityStore, StoredIdentity } from '../oauth/types.js'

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

/** A verification token of the memory data provider. */
export interface MemoryVerificationToken extends StoredVerificationToken {
  /** Consumed, or invalidated by a newer token. */
  consumedAt: Date | undefined
}

/** A recovery code of the memory data provider. */
export interface MemoryRecoveryCode {
  userId: string
  /** Keyed hash of the code. */
  codeHash: string
  usedAt: Date | null
}

/** A trusted device of the memory data provider. */
export interface MemoryTrustedDevice extends TrustedDevice {
  /** SHA-256 of the device token. */
  tokenHash: string
  revokedAt: Date | null
}

/** A passkey of the memory data provider. */
export type MemoryPasskey = StoredPasskey

/** An OAuth identity of the memory data provider. */
export type MemoryIdentity = StoredIdentity

/** Tables of the memory data provider, for the assertions of tests. */
export interface MemoryTables {
  users: Map<string, MemoryUser>
  /** Refresh tokens by hash. */
  refreshTokens: Map<string, RefreshTokenData>
  /** Session records by id. */
  sessions: Map<string, StoredSession>
  /** Verification tokens by id. */
  tokens: Map<string, MemoryVerificationToken>
  /** Second factors by id. */
  mfaFactors: Map<string, MfaFactor>
  /** Recovery codes by row id. */
  recoveryCodes: Map<string, MemoryRecoveryCode>
  /** Trusted devices by id. */
  trustedDevices: Map<string, MemoryTrustedDevice>
  /** Passkeys by id. */
  passkeys: Map<string, MemoryPasskey>
  /** OAuth identities by id. */
  identities: Map<string, MemoryIdentity>
}

/** The memory data provider, with its tables. */
export interface MemoryDataProvider extends DataProvider {
  users: Required<UserStore>
  sessions: SessionStore
  tokens: Required<VerificationTokenStore>
  mfa: MfaStore
  trustedDevices: TrustedDeviceStore
  passkeys: PasskeyStore
  identities: IdentityStore
  readonly tables: MemoryTables
  /** Events stored by `recordEvent()`, committed ones only. */
  readonly events: AuthEvent[]
}

const OPTIONS = ['users'] satisfies (keyof MemoryDataProviderOptions)[]

const TABLES = [
  'users',
  'refreshTokens',
  'sessions',
  'tokens',
  'mfaFactors',
  'recoveryCodes',
  'trustedDevices',
  'passkeys',
  'identities',
] as const satisfies readonly (keyof MemoryTables)[]

const copyTables = (tables: MemoryTables): MemoryTables =>
  Object.fromEntries(
    TABLES.map((name) => [
      name,
      new Map(
        [...(tables[name] as Map<string, object>)].map(([key, row]) => [
          key,
          { ...row },
        ])
      ),
    ])
  ) as unknown as MemoryTables

const isActive = (session: StoredSession, now: number) =>
  !session.revokedAt &&
  (session.expiresAt === undefined || session.expiresAt.getTime() > now)

const isActiveDevice = (device: MemoryTrustedDevice, at: number) =>
  !device.revokedAt && device.expiresAt.getTime() > at

const accountOf = (user: MemoryUser): AuthAccount => ({
  userId: user.id,
  email: user.email,
  emailVerified: user.emailVerified ?? false,
  status: user.status ?? 'active',
  hasPassword: Boolean(user.passwordHash),
  passwordHash: user.passwordHash ?? null,
})

const publicToken = (
  token: MemoryVerificationToken
): StoredVerificationToken => {
  const stored: Partial<MemoryVerificationToken> = { ...token }
  delete stored.consumedAt
  return stored as StoredVerificationToken
}

const copyPasskey = (passkey: MemoryPasskey): StoredPasskey => ({
  ...passkey,
  transports: [...passkey.transports],
})

const STORES = [
  'users',
  'sessions',
  'tokens',
  'mfa',
  'trustedDevices',
  'passkeys',
  'identities',
] as const satisfies readonly (keyof DataProvider)[]

/** A row a transaction changed, with its value before (`undefined`: absent). */
interface RowChange {
  table: (typeof TABLES)[number]
  key: string
  previous: object | undefined
}

/** Writes of a running transaction, undone when it fails. */
interface TransactionLog {
  changes: RowChange[]
  events: AuthEvent[]
}

const sameRow = (a: object | undefined, b: object | undefined) => {
  if (!a || !b) return a === b
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(
    (key) => left[key] === right[key]
  )
}

/** The rows of `tables` that differ from `before`, with their value there. */
const changesSince = (before: MemoryTables, tables: MemoryTables) =>
  TABLES.flatMap((table) => {
    const was = before[table] as Map<string, object>
    const now = tables[table] as Map<string, object>
    return [...new Set([...was.keys(), ...now.keys()])]
      .filter((key) => !sameRow(was.get(key), now.get(key)))
      .map((key): RowChange => ({ table, key, previous: was.get(key) }))
  })

/**
 * Undoes the writes of a transaction made after `mark`: the rows it
 * changed get their previous value back, its events are removed. The
 * writes made beside it, outside a transaction, are kept.
 */
const rollBack = (
  tables: MemoryTables,
  events: AuthEvent[],
  log: TransactionLog,
  mark: { changes: number; events: number }
) => {
  for (const change of log.changes.splice(mark.changes).reverse()) {
    const table = tables[change.table] as Map<string, object>
    if (change.previous) table.set(change.key, change.previous)
    else table.delete(change.key)
  }
  const discarded = new Set(log.events.splice(mark.events))
  const kept = events.filter((event) => !discarded.has(event))
  events.splice(0, events.length, ...kept)
}

/**
 * The provider a transaction gives to its steps: the members of `base`,
 * on the same tables, with their writes logged to be undone. Its own
 * `transaction()` runs a nested step at once, inside this one, and undoes
 * the writes of that step alone when it fails (a savepoint): nested steps
 * get this provider, so they never wait for the running transaction.
 */
const scopeToTransaction = (
  base: DataProvider,
  tables: MemoryTables,
  events: AuthEvent[],
  log: TransactionLog
): DataProvider => {
  const logged = (owner: object) =>
    Object.fromEntries(
      Object.entries(owner).map(([key, member]) => {
        if (typeof member !== 'function') return [key, member]
        const method = member as (...args: unknown[]) => unknown
        return [
          key,
          async (...args: unknown[]) => {
            const before = copyTables(tables)
            try {
              return await method.apply(owner, args)
            } finally {
              log.changes.push(...changesSince(before, tables))
            }
          },
        ]
      })
    )
  const scoped: Record<string, unknown> = logged(base)
  for (const store of STORES) {
    const members = base[store]
    if (members) scoped[store] = logged(members)
  }
  const tx = scoped as unknown as DataProvider
  const { recordEvent } = base
  if (recordEvent) {
    tx.recordEvent = async (event) => {
      await recordEvent.call(base, event)
      log.events.push(event)
    }
  }
  tx.transaction = async (fn) => {
    const mark = { changes: log.changes.length, events: log.events.length }
    try {
      return await fn(tx)
    } catch (error) {
      rollBack(tables, events, log, mark)
      throw error
    }
  }
  return tx
}

/**
 * A complete data provider in memory, for tests and prototypes: every
 * method, `isSessionRevoked()`, the `users`, `sessions`, `tokens`, `mfa`,
 * `trustedDevices`, `passkeys` and `identities` stores, `transaction()`
 * and `recordEvent()`. Transactions run one at a time, so that parallel
 * requests keep the single-use contracts; a failed one undoes its writes
 * only. Data is lost when the process stops.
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
    tokens: new Map(),
    mfaFactors: new Map(),
    recoveryCodes: new Map(),
    trustedDevices: new Map(),
    passkeys: new Map(),
    identities: new Map(),
  }
  const events: AuthEvent[] = []
  /** The running transaction, settled or not: the next one waits for it. */
  let running: Promise<unknown> = Promise.resolve()

  const findByEmail = (email: string) =>
    [...tables.users.values()].find(
      (user) => user.email?.trim().toLowerCase() === email
    )

  const findToken = ({ tokenHash, purpose, at }: VerificationTokenQuery) =>
    [...tables.tokens.values()].find(
      (token) =>
        token.tokenHash === tokenHash &&
        token.purpose === purpose &&
        token.consumedAt === undefined &&
        token.expiresAt.getTime() > at.getTime() &&
        token.attempts < token.maxAttempts
    )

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
      return (
        Boolean(tables.sessions.get(sessionId)?.revokedAt) ||
        [...tables.refreshTokens.values()].some(
          (token) => token.sessionId === sessionId && token.revokedAt
        )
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

    async updatePasswordHash(userId, passwordHash, previousHash) {
      const user = tables.users.get(userId)
      // Compare-and-set: a reset made since the login is kept.
      if (user && (user.passwordHash ?? null) === previousHash) {
        user.passwordHash = passwordHash
      }
    },

    users: {
      async findAccount(userId) {
        const user = tables.users.get(userId)
        return user && accountOf(user)
      },

      async findByEmail(email) {
        const user = findByEmail(email)
        return user && accountOf(user)
      },

      async create(input) {
        if (findByEmail(input.email)) {
          throw new Error(`Memory data provider: ${input.email} is taken.`)
        }
        const id = crypto.randomUUID()
        tables.users.set(id, {
          ...input.extra,
          id,
          username: input.email,
          email: input.email,
          passwordHash: input.passwordHash,
          emailVerified: input.emailVerified,
          status: input.emailVerified ? 'active' : 'unverified',
        })
        return { userId: id }
      },

      async markEmailVerified(userId) {
        const user = tables.users.get(userId)
        if (!user) return
        user.emailVerified = true
        if (user.status === 'unverified') user.status = 'active'
      },

      async setPasswordHash(userId, passwordHash) {
        const user = tables.users.get(userId)
        if (user) user.passwordHash = passwordHash
      },

      async setEmail(userId, email) {
        const owner = findByEmail(email)
        if (owner && owner.id !== userId) return 'taken'
        const user = tables.users.get(userId)
        if (user) {
          // The username follows the email of accounts created by sign-up.
          if (user.username === user.email) user.username = email
          user.email = email
          user.emailVerified = true
          if (user.status === 'unverified') user.status = 'active'
        }
        return 'updated'
      },
    },

    tokens: {
      async create(token) {
        const now = new Date()
        for (const stored of tables.tokens.values()) {
          if (
            stored.purpose === token.purpose &&
            stored.userId === token.userId &&
            stored.scope === token.scope
          ) {
            stored.consumedAt ??= now
          }
        }
        const id = crypto.randomUUID()
        tables.tokens.set(id, {
          ...token,
          id,
          attempts: 0,
          createdAt: now,
          consumedAt: undefined,
        })
        return { id }
      },

      async find(query) {
        const token = findToken(query)
        return token && publicToken(token)
      },

      async consume(query) {
        const token = findToken(query)
        if (!token) return undefined
        token.consumedAt = query.at
        return publicToken(token)
      },

      async invalidate({ userId, purposes, at }) {
        for (const token of tables.tokens.values()) {
          if (token.userId === userId && purposes.includes(token.purpose)) {
            token.consumedAt ??= at
          }
        }
      },

      async recordFailedAttempt(id) {
        const token = tables.tokens.get(id)
        if (!token) return 0
        token.attempts += 1
        return token.attempts
      },

      async update(id, payload) {
        const token = tables.tokens.get(id)
        if (token) token.payload = { ...payload }
      },
    },

    mfa: {
      async listFactors(userId) {
        return [...tables.mfaFactors.values()]
          .filter((factor) => factor.userId === userId)
          .map((factor) => ({ ...factor }))
      },

      async createFactor(factor) {
        const id = crypto.randomUUID()
        tables.mfaFactors.set(id, {
          ...factor,
          id,
          primary: false,
          verifiedAt: null,
          createdAt: new Date(),
          lastUsedAt: null,
          lastUsedStep: null,
        })
        return { factorId: id }
      },

      async verifyFactor(factorId, at, { makePrimary }) {
        const factor = tables.mfaFactors.get(factorId)
        if (!factor) return
        factor.verifiedAt = at
        if (makePrimary) await provider.mfa.setPrimary(factor.userId, factorId)
      },

      async setPrimary(userId, factorId) {
        if (tables.mfaFactors.get(factorId)?.userId !== userId) return
        for (const factor of tables.mfaFactors.values()) {
          if (factor.userId === userId) factor.primary = factor.id === factorId
        }
      },

      async deleteFactor(factorId) {
        tables.mfaFactors.delete(factorId)
      },

      async touchFactor(factorId, { lastUsedAt, lastUsedStep }) {
        const factor = tables.mfaFactors.get(factorId)
        if (!factor) return false
        if (lastUsedStep !== undefined) {
          if (
            factor.lastUsedStep !== null &&
            factor.lastUsedStep >= lastUsedStep
          ) {
            return false
          }
          factor.lastUsedStep = lastUsedStep
        }
        factor.lastUsedAt = lastUsedAt
        return true
      },

      async replaceRecoveryCodes(userId, codeHashes) {
        await provider.mfa.deleteRecoveryCodes(userId)
        for (const codeHash of codeHashes) {
          tables.recoveryCodes.set(crypto.randomUUID(), {
            userId,
            codeHash,
            usedAt: null,
          })
        }
      },

      async useRecoveryCode(userId, codeHashes, at) {
        const unused = [...tables.recoveryCodes.values()].filter(
          (code) => code.userId === userId && !code.usedAt
        )
        const code = unused.find((item) => codeHashes.includes(item.codeHash))
        if (!code) return undefined
        code.usedAt = at
        return { remaining: unused.length - 1 }
      },

      async countRecoveryCodes(userId) {
        return [...tables.recoveryCodes.values()].filter(
          (code) => code.userId === userId && !code.usedAt
        ).length
      },

      async deleteRecoveryCodes(userId) {
        for (const [id, code] of tables.recoveryCodes) {
          if (code.userId === userId) tables.recoveryCodes.delete(id)
        }
      },
    },

    trustedDevices: {
      async create({ userId, tokenHash, label, expiresAt }) {
        const id = crypto.randomUUID()
        tables.trustedDevices.set(id, {
          id,
          userId,
          tokenHash,
          label,
          createdAt: new Date(),
          expiresAt,
          revokedAt: null,
        })
        return { id }
      },

      async findValid({ userId, tokenHash, at }) {
        const device = [...tables.trustedDevices.values()].find(
          (item) =>
            item.userId === userId &&
            item.tokenHash === tokenHash &&
            isActiveDevice(item, at.getTime())
        )
        return device && { id: device.id }
      },

      async list(userId) {
        const now = Date.now()
        return [...tables.trustedDevices.values()]
          .filter(
            (device) => device.userId === userId && isActiveDevice(device, now)
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map(({ id, label, createdAt, expiresAt }) => ({
            id,
            userId,
            label,
            createdAt,
            expiresAt,
          }))
      },

      async revoke(id, at) {
        const device = tables.trustedDevices.get(id)
        if (!device || !isActiveDevice(device, at.getTime())) return false
        device.revokedAt = at
        return true
      },

      async revokeAll(userId, at) {
        let count = 0
        for (const device of tables.trustedDevices.values()) {
          if (
            device.userId === userId &&
            isActiveDevice(device, at.getTime())
          ) {
            device.revokedAt = at
            count += 1
          }
        }
        return count
      },
    },

    passkeys: {
      async list(userId) {
        return [...tables.passkeys.values()]
          .filter((passkey) => passkey.userId === userId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map(copyPasskey)
      },

      async findByCredentialId(credentialId) {
        const passkey = [...tables.passkeys.values()].find(
          (item) => item.credentialId === credentialId
        )
        return passkey && copyPasskey(passkey)
      },

      async create(input) {
        const taken = [...tables.passkeys.values()].some(
          (item) => item.credentialId === input.credentialId
        )
        if (taken) return 'taken'
        const id = crypto.randomUUID()
        tables.passkeys.set(id, {
          ...input,
          transports: [...input.transports],
          id,
          createdAt: new Date(),
          lastUsedAt: null,
        })
        return { id }
      },

      async updateUsage(id, { counter, lastUsedAt, backedUp }) {
        const passkey = tables.passkeys.get(id)
        if (!passkey) return
        passkey.counter = counter
        passkey.lastUsedAt = lastUsedAt
        passkey.backedUp = backedUp
      },

      async rename(id, name) {
        const passkey = tables.passkeys.get(id)
        if (passkey) passkey.name = name
      },

      async delete(id) {
        tables.passkeys.delete(id)
      },
    },

    identities: {
      async find({ provider, subject }) {
        const identity = [...tables.identities.values()].find(
          (item) => item.provider === provider && item.subject === subject
        )
        return identity && { ...identity }
      },

      async listByUser(userId) {
        return [...tables.identities.values()]
          .filter((identity) => identity.userId === userId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((identity) => ({ ...identity }))
      },

      async create(input) {
        const taken = [...tables.identities.values()].some(
          (item) =>
            item.provider === input.provider && item.subject === input.subject
        )
        if (taken) return 'taken'
        const id = crypto.randomUUID()
        tables.identities.set(id, {
          ...input,
          id,
          createdAt: new Date(),
          lastUsedAt: null,
        })
        return { id }
      },

      async update(id, patch) {
        const identity = tables.identities.get(id)
        if (!identity) return
        identity.lastUsedAt = patch.lastUsedAt
        identity.email = patch.email
        if ('tokens' in patch) identity.tokens = patch.tokens ?? null
      },

      async delete(id) {
        tables.identities.delete(id)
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

    // One transaction at a time: the next one waits for the running one.
    // `fn` gets a provider scoped to the transaction, made from the
    // provider the method is called on: a copy without some stores keeps
    // them out of the step.
    transaction(this: DataProvider, fn) {
      const tx = scopeToTransaction(this, tables, events, {
        changes: [],
        events: [],
      })
      const result = running.then(() => tx.transaction!(fn))
      running = result.catch(() => undefined)
      return result
    },
  }
  return provider
}

/** Messages captured by `createMessageOutbox()`. */
export interface MessageOutbox {
  /** `messages.send` of `createAuth()`. */
  send: MessagesOptions['send']
  /** Every message sent, oldest first. */
  readonly messages: AuthMessage[]
  /** The last message of a type, to an address when given. */
  last<Type extends AuthMessageType>(
    type: Type,
    to?: string
  ): Extract<AuthMessage, { type: Type }> | undefined
}

/**
 * A `messages.send` that keeps the messages, for tests: read the links
 * and tokens the users would receive.
 *
 * @example
 * const outbox = createMessageOutbox()
 * const auth = createAuth({ …, messages: { send: outbox.send } })
 * const { token } = outbox.last('password_reset', 'ada@example.com')!
 */
export const createMessageOutbox = (): MessageOutbox => {
  const messages: AuthMessage[] = []
  return {
    messages,
    send: async (message) => {
      messages.push(message)
    },
    last<Type extends AuthMessageType>(type: Type, to?: string) {
      return messages.findLast(
        (message): message is Extract<AuthMessage, { type: Type }> =>
          message.type === type && (to === undefined || message.to === to)
      )
    },
  }
}

/**
 * Computes the TOTP code an authenticator app shows for `secret` at `at`.
 *
 * @example
 * const { factorId, secret } = await enrollResponse.json()
 * const code = await generateTotp(secret)
 * await client.post(`/auth/mfa/factors/${factorId}/confirm`, { code })
 */
export const generateTotp = (
  secret: string,
  at: Date = new Date(),
  options: { digits?: 6 | 8; period?: number } = {}
): Promise<string> => {
  const { digits = 6, period = 30 } = options
  return totpAt(secret, Math.floor(at.getTime() / 1000 / period), { digits })
}

export {
  createVirtualAuthenticator,
  type VirtualAssertionInput,
  type VirtualAuthenticationResponse,
  type VirtualAuthenticator,
  type VirtualAuthenticatorOptions,
  type VirtualCreationOptions,
  type VirtualCredential,
  type VirtualRegistrationResponse,
  type VirtualRequestOptions,
} from './webauthn.js'

export {
  createFakeOidcProvider,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type FakeOidcProviderOptions,
} from './oidc.js'
