import { randomUUID } from 'node:crypto'
import type {
  AccountStatus,
  AmrValue,
  AuthAccount,
  AuthMethod,
  DataProvider,
  MfaFactor,
  MfaFactorType,
  PasskeyDeviceType,
  RefreshTokenData,
  StoredIdentity,
  StoredPasskey,
  StoredSession,
  StoredVerificationToken,
  VerificationPurpose,
  VerificationTokenQuery,
} from '@dotpress/auth'
import {
  dateOrNull,
  dateOrUndefined,
  iso,
  isoOrNull,
  isUniqueViolation,
  json,
  type Database,
} from './database.ts'

// Rows, as SQLite returns them: snake_case columns, 0/1 booleans, TEXT
// dates and JSON.

export interface UserRow {
  id: string
  email: string
  email_verified: number
  status: AccountStatus
  password_hash: string | null
  role: 'user' | 'admin'
  name: string | null
  created_at: string
}

interface RefreshTokenRow {
  user_id: string
  access_token_id: string
  session_id: string
  expires_at: string
  used_at: string | null
  revoked_at: string | null
}

interface SessionRow {
  id: string
  user_id: string
  client_id: string | null
  method: AuthMethod
  amr: string
  created_at: string
  last_active_at: string
  expires_at: string | null
  mfa_verified_at: string | null
  reauthenticated_at: string | null
  actor_id: string | null
  ip_address: string
  user_agent: string
  revoked_at: string | null
  revoked_reason: string | null
}

interface TokenRow {
  id: string
  purpose: VerificationPurpose
  token_hash: string
  user_id: string | null
  identifier: string | null
  scope: string | null
  payload: string
  expires_at: string
  max_attempts: number
  attempts: number
  created_at: string
}

interface FactorRow {
  id: string
  user_id: string
  type: MfaFactorType
  label: string | null
  secret: string | null
  phone_number: string | null
  is_primary: number
  verified_at: string | null
  created_at: string
  last_used_at: string | null
  last_used_step: number | null
}

interface DeviceRow {
  id: string
  user_id: string
  label: string
  created_at: string
  expires_at: string
}

interface PasskeyRow {
  id: string
  user_id: string
  credential_id: string
  public_key: string
  counter: number
  transports: string
  device_type: PasskeyDeviceType
  backed_up: number
  name: string
  aaguid: string
  created_at: string
  last_used_at: string | null
}

interface IdentityRow {
  id: string
  user_id: string
  provider: string
  subject: string
  email: string | null
  tokens: string | null
  created_at: string
  last_used_at: string | null
}

/** Addresses are stored trimmed and lowercase. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase()

const toAccount = (row: UserRow): AuthAccount => ({
  userId: row.id,
  email: row.email,
  emailVerified: row.email_verified === 1,
  status: row.status,
  hasPassword: row.password_hash !== null,
  passwordHash: row.password_hash,
})

const toSession = (row: SessionRow): StoredSession => ({
  id: row.id,
  userId: row.user_id,
  clientId: row.client_id ?? undefined,
  method: row.method,
  amr: JSON.parse(row.amr) as AmrValue[],
  createdAt: new Date(row.created_at),
  lastActiveAt: new Date(row.last_active_at),
  expiresAt: dateOrUndefined(row.expires_at),
  mfaVerifiedAt: dateOrUndefined(row.mfa_verified_at),
  reauthenticatedAt: dateOrUndefined(row.reauthenticated_at),
  actor: row.actor_id === null ? undefined : { userId: row.actor_id },
  ipAddress: row.ip_address,
  userAgent: row.user_agent,
  revokedAt: dateOrUndefined(row.revoked_at),
  revokedReason: row.revoked_reason ?? undefined,
})

const toToken = (row: TokenRow): StoredVerificationToken => ({
  id: row.id,
  purpose: row.purpose,
  tokenHash: row.token_hash,
  userId: row.user_id,
  identifier: row.identifier,
  scope: row.scope,
  payload: JSON.parse(row.payload) as Record<string, unknown>,
  expiresAt: new Date(row.expires_at),
  maxAttempts: row.max_attempts,
  attempts: row.attempts,
  createdAt: new Date(row.created_at),
})

const toFactor = (row: FactorRow): MfaFactor => ({
  id: row.id,
  userId: row.user_id,
  type: row.type,
  label: row.label,
  secret: row.secret,
  phoneNumber: row.phone_number,
  primary: row.is_primary === 1,
  verifiedAt: dateOrNull(row.verified_at),
  createdAt: new Date(row.created_at),
  lastUsedAt: dateOrNull(row.last_used_at),
  lastUsedStep: row.last_used_step,
})

const toPasskey = (row: PasskeyRow): StoredPasskey => ({
  id: row.id,
  userId: row.user_id,
  credentialId: row.credential_id,
  publicKey: row.public_key,
  counter: row.counter,
  transports: JSON.parse(row.transports) as string[],
  deviceType: row.device_type,
  backedUp: row.backed_up === 1,
  name: row.name,
  aaguid: row.aaguid,
  createdAt: new Date(row.created_at),
  lastUsedAt: dateOrNull(row.last_used_at),
})

const toIdentity = (row: IdentityRow): StoredIdentity => ({
  id: row.id,
  userId: row.user_id,
  provider: row.provider,
  subject: row.subject,
  email: row.email,
  tokens: row.tokens,
  createdAt: new Date(row.created_at),
  lastUsedAt: dateOrNull(row.last_used_at),
})

// A token is valid until consumed, expired, or out of attempts.
const VALID_TOKEN = `token_hash = ? AND purpose = ? AND consumed_at IS NULL
  AND expires_at > ? AND attempts < max_attempts`

// A session is active until revoked or past its absolute timeout.
const ACTIVE_SESSION =
  'revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)'

const tokenParams = ({ tokenHash, purpose, at }: VerificationTokenQuery) =>
  [tokenHash, purpose, iso(at)] as const

/**
 * The data provider of `@dotpress/auth` over SQL: every method and store,
 * `transaction()` and `recordEvent()`. Each method is one query, or a few
 * in `db.atomic()`. The methods that must be atomic rely on SQL: UNIQUE
 * constraints, and `UPDATE … WHERE <still valid>` checked by its count of
 * changed rows, so that of two parallel calls one wins. The queries are
 * the same on PostgreSQL or MySQL, with their placeholders.
 */
export const createSqlDataProvider = (db: Database): DataProvider => {
  const findUser = (userId: string) =>
    db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId)

  const findUserByEmail = (email: string) =>
    db.get<UserRow>(
      'SELECT * FROM users WHERE email = ?',
      normalizeEmail(email)
    )

  const setPrimary = (userId: string, factorId: string) =>
    db.atomic(() => {
      const owned = db.get(
        'SELECT 1 FROM mfa_factors WHERE id = ? AND user_id = ?',
        factorId,
        userId
      )
      if (!owned) return
      // Cleared first: the unique index allows one primary factor per user.
      db.write(
        'UPDATE mfa_factors SET is_primary = 0 WHERE user_id = ? AND is_primary = 1',
        userId
      )
      db.write('UPDATE mfa_factors SET is_primary = 1 WHERE id = ?', factorId)
    })

  const provider: DataProvider = {
    storeRefreshToken: (token) =>
      db.run(() => {
        db.write(
          `INSERT INTO refresh_tokens (token_hash, user_id, access_token_id, session_id, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
          token.tokenHash,
          token.userId,
          token.accessTokenId,
          token.sessionId,
          iso(token.expiresAt)
        )
      }),

    findRefreshToken: (tokenHash) =>
      db.run((): RefreshTokenData | undefined => {
        const row = db.get<RefreshTokenRow>(
          'SELECT * FROM refresh_tokens WHERE token_hash = ?',
          tokenHash
        )
        return (
          row && {
            userId: row.user_id,
            accessTokenId: row.access_token_id,
            sessionId: row.session_id,
            expiresAt: new Date(row.expires_at),
            isUsed: row.used_at !== null,
            usedAt: dateOrNull(row.used_at),
            revokedAt: dateOrNull(row.revoked_at),
          }
        )
      }),

    markRefreshTokenAsUsed: (tokenHash, usedAt) =>
      db.run(() => {
        db.write(
          'UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ?',
          iso(usedAt),
          tokenHash
        )
      }),

    revokeUserTokens: (userId) =>
      db.run(() => {
        db.write(
          'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          iso(new Date()),
          userId
        )
      }),

    revokeSessionTokens: (sessionId) =>
      db.run(() => {
        db.write(
          'UPDATE refresh_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL',
          iso(new Date()),
          sessionId
        )
      }),

    // On every authenticated request: the access tokens of a revoked
    // session stop working at once, instead of at their expiry.
    isSessionRevoked: (sessionId) =>
      db.run(
        () =>
          db.get(
            `SELECT 1 FROM refresh_tokens WHERE session_id = ? AND revoked_at IS NOT NULL
             UNION ALL SELECT 1 FROM sessions WHERE id = ? AND revoked_at IS NOT NULL
             LIMIT 1`,
            sessionId,
            sessionId
          ) !== undefined
      ),

    // On every authenticated request: becomes ctx.user. A suspended or
    // disabled account has no user: its access tokens stop working.
    findUserById: (userId) =>
      db.run(() => {
        const row = findUser(userId)
        return row && row.status !== 'disabled' && row.status !== 'suspended'
          ? { id: row.id, email: row.email, roles: [row.role] }
          : undefined
      }),

    // At login: the username is the email address.
    findUserIdentifiers: (username) =>
      db.run(() => {
        const row = findUserByEmail(username)
        return (
          row && {
            userId: row.id,
            passwordHash: row.password_hash,
            role: row.role,
            status: row.status,
          }
        )
      }),

    // Compare-and-set: a password reset or change made since the login
    // checked the previous hash is kept.
    updatePasswordHash: (userId, passwordHash, previousHash) =>
      db.run(() => {
        db.write(
          'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?',
          passwordHash,
          userId,
          previousHash
        )
      }),

    users: {
      findAccount: (userId) =>
        db.run(() => {
          const row = findUser(userId)
          return row && toAccount(row)
        }),

      findByEmail: (email) =>
        db.run(() => {
          const row = findUserByEmail(email)
          return row && toAccount(row)
        }),

      // Sign-up, OAuth sign-up, sign-up by magic link. The UNIQUE
      // constraint on the email refuses a second account.
      create: (user) =>
        db.run(() => {
          const id = randomUUID()
          db.write(
            `INSERT INTO users (id, email, email_verified, status, password_hash, name, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id,
            normalizeEmail(user.email),
            user.emailVerified ? 1 : 0,
            user.emailVerified ? 'active' : 'unverified',
            user.passwordHash,
            typeof user.extra.name === 'string' ? user.extra.name : null,
            iso(new Date())
          )
          return { userId: id }
        }),

      markEmailVerified: (userId) =>
        db.run(() => {
          db.write(
            `UPDATE users SET email_verified = 1,
               status = CASE status WHEN 'unverified' THEN 'active' ELSE status END
             WHERE id = ?`,
            userId
          )
        }),

      setPasswordHash: (userId, passwordHash) =>
        db.run(() => {
          db.write(
            'UPDATE users SET password_hash = ? WHERE id = ?',
            passwordHash,
            userId
          )
        }),

      // 'taken' when another account got the address since the change was
      // asked: the UNIQUE constraint decides between parallel changes.
      setEmail: (userId, email) =>
        db.run(() => {
          try {
            db.write(
              `UPDATE users SET email = ?, email_verified = 1,
                 status = CASE status WHEN 'unverified' THEN 'active' ELSE status END
               WHERE id = ?`,
              normalizeEmail(email),
              userId
            )
            return 'updated'
          } catch (error) {
            if (isUniqueViolation(error)) return 'taken'
            throw error
          }
        }),
    },

    sessions: {
      create: (session) =>
        db.run(() => {
          db.write(
            `INSERT INTO sessions (id, user_id, client_id, method, amr, created_at, last_active_at,
               expires_at, mfa_verified_at, actor_id, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            session.id,
            session.userId,
            session.clientId ?? null,
            session.method,
            json(session.amr),
            iso(session.createdAt),
            iso(session.lastActiveAt),
            isoOrNull(session.expiresAt),
            isoOrNull(session.mfaVerifiedAt),
            session.actor?.userId ?? null,
            session.ipAddress,
            session.userAgent
          )
        }),

      find: (sessionId) =>
        db.run(() => {
          const row = db.get<SessionRow>(
            'SELECT * FROM sessions WHERE id = ?',
            sessionId
          )
          return row && toSession(row)
        }),

      listByUser: (userId) =>
        db.run(() =>
          db
            .all<SessionRow>(
              `SELECT * FROM sessions WHERE user_id = ? AND ${ACTIVE_SESSION}
               ORDER BY created_at DESC, rowid DESC`,
              userId,
              iso(new Date())
            )
            .map(toSession)
        ),

      // The fields absent from the patch keep their value.
      update: (sessionId, patch) =>
        db.run(() => {
          db.write(
            `UPDATE sessions SET
               last_active_at = COALESCE(?, last_active_at),
               mfa_verified_at = COALESCE(?, mfa_verified_at),
               reauthenticated_at = COALESCE(?, reauthenticated_at),
               amr = COALESCE(?, amr)
             WHERE id = ?`,
            isoOrNull(patch.lastActiveAt),
            isoOrNull(patch.mfaVerifiedAt),
            isoOrNull(patch.reauthenticatedAt),
            patch.amr ? json(patch.amr) : null,
            sessionId
          )
        }),

      // Once: of two parallel revocations, one changes the row.
      revoke: (sessionId, reason, at) =>
        db.run(
          () =>
            db.write(
              `UPDATE sessions SET revoked_at = ?, revoked_reason = ?
               WHERE id = ? AND revoked_at IS NULL`,
              iso(at),
              reason,
              sessionId
            ) === 1
        ),

      revokeByUser: (userId, reason, at, { exceptSessionId } = {}) =>
        db.run(() =>
          db
            .all<{ id: string }>(
              `UPDATE sessions SET revoked_at = ?, revoked_reason = ?
               WHERE user_id = ? AND id IS NOT ? AND ${ACTIVE_SESSION}
               RETURNING id`,
              iso(at),
              reason,
              userId,
              exceptSessionId ?? null,
              iso(at)
            )
            .map((row) => row.id)
        ),
    },

    tokens: {
      // A new token replaces the previous ones of the same purpose, user
      // and scope.
      create: (token) =>
        db.run(() =>
          db.atomic(() => {
            const now = iso(new Date())
            db.write(
              `UPDATE verification_tokens SET consumed_at = ?
               WHERE purpose = ? AND user_id IS ? AND scope IS ? AND consumed_at IS NULL`,
              now,
              token.purpose,
              token.userId,
              token.scope
            )
            const id = randomUUID()
            db.write(
              `INSERT INTO verification_tokens (id, purpose, token_hash, user_id, identifier, scope,
                 payload, expires_at, max_attempts, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              id,
              token.purpose,
              token.tokenHash,
              token.userId,
              token.identifier,
              token.scope,
              json(token.payload),
              iso(token.expiresAt),
              token.maxAttempts,
              now
            )
            return { id }
          })
        ),

      find: (query) =>
        db.run(() => {
          const row = db.get<TokenRow>(
            `SELECT * FROM verification_tokens WHERE ${VALID_TOKEN}`,
            ...tokenParams(query)
          )
          return row && toToken(row)
        }),

      // Of two parallel consumptions, one updates the row.
      consume: (query) =>
        db.run(() => {
          const row = db.get<TokenRow>(
            `UPDATE verification_tokens SET consumed_at = ?
             WHERE ${VALID_TOKEN} RETURNING *`,
            iso(query.at),
            ...tokenParams(query)
          )
          return row && toToken(row)
        }),

      invalidate: ({ userId, purposes, at }) =>
        db.run(() => {
          db.write(
            `UPDATE verification_tokens SET consumed_at = ?
             WHERE user_id = ? AND consumed_at IS NULL
               AND purpose IN (SELECT value FROM json_each(?))`,
            iso(at),
            userId,
            json(purposes)
          )
        }),

      recordFailedAttempt: (id) =>
        db.run(
          () =>
            db.get<{ attempts: number }>(
              `UPDATE verification_tokens SET attempts = attempts + 1
               WHERE id = ? RETURNING attempts`,
              id
            )?.attempts ?? 0
        ),

      update: (id, payload) =>
        db.run(() => {
          db.write(
            'UPDATE verification_tokens SET payload = ? WHERE id = ?',
            json(payload),
            id
          )
        }),
    },

    mfa: {
      listFactors: (userId) =>
        db.run(() =>
          db
            .all<FactorRow>(
              'SELECT * FROM mfa_factors WHERE user_id = ? ORDER BY created_at, rowid',
              userId
            )
            .map(toFactor)
        ),

      createFactor: (factor) =>
        db.run(() => {
          const id = randomUUID()
          db.write(
            `INSERT INTO mfa_factors (id, user_id, type, label, secret, phone_number, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id,
            factor.userId,
            factor.type,
            factor.label,
            factor.secret,
            factor.phoneNumber,
            iso(new Date())
          )
          return { factorId: id }
        }),

      verifyFactor: (factorId, at, { makePrimary }) =>
        db.run(() =>
          db.atomic(() => {
            const row = db.get<{ user_id: string }>(
              'UPDATE mfa_factors SET verified_at = ? WHERE id = ? RETURNING user_id',
              iso(at),
              factorId
            )
            if (row && makePrimary) setPrimary(row.user_id, factorId)
          })
        ),

      setPrimary: (userId, factorId) =>
        db.run(() => setPrimary(userId, factorId)),

      deleteFactor: (factorId) =>
        db.run(() => {
          db.write('DELETE FROM mfa_factors WHERE id = ?', factorId)
        }),

      // A TOTP time step is accepted once: the update only passes a newer
      // step, so of two parallel uses of a code, one wins.
      touchFactor: (factorId, { lastUsedAt, lastUsedStep }) =>
        db.run(() => {
          const step = lastUsedStep ?? null
          return (
            db.write(
              `UPDATE mfa_factors SET last_used_at = ?, last_used_step = COALESCE(?, last_used_step)
               WHERE id = ? AND (? IS NULL OR last_used_step IS NULL OR last_used_step < ?)`,
              iso(lastUsedAt),
              step,
              factorId,
              step,
              step
            ) === 1
          )
        }),

      replaceRecoveryCodes: (userId, codeHashes) =>
        db.run(() =>
          db.atomic(() => {
            db.write('DELETE FROM mfa_recovery_codes WHERE user_id = ?', userId)
            db.write(
              `INSERT INTO mfa_recovery_codes (user_id, code_hash)
               SELECT ?, value FROM json_each(?)`,
              userId,
              json(codeHashes)
            )
          })
        ),

      // `codeHashes` are the hashes of one code under each secret key.
      // Of two parallel uses of a code, one updates the row: the outer
      // UPDATE checks `used_at` again, as databases that do not serialize
      // the statements (PostgreSQL in READ COMMITTED) require.
      useRecoveryCode: (userId, codeHashes, at) =>
        db.run(() =>
          db.atomic(() => {
            const used = db.write(
              `UPDATE mfa_recovery_codes SET used_at = ?
               WHERE used_at IS NULL AND id = (
                 SELECT id FROM mfa_recovery_codes
                 WHERE user_id = ? AND used_at IS NULL
                   AND code_hash IN (SELECT value FROM json_each(?))
                 LIMIT 1
               )`,
              iso(at),
              userId,
              json(codeHashes)
            )
            if (used === 0) return undefined
            const { remaining } = db.get<{ remaining: number }>(
              `SELECT count(*) AS remaining FROM mfa_recovery_codes
               WHERE user_id = ? AND used_at IS NULL`,
              userId
            ) ?? { remaining: 0 }
            return { remaining }
          })
        ),

      countRecoveryCodes: (userId) =>
        db.run(
          () =>
            db.get<{ count: number }>(
              `SELECT count(*) AS count FROM mfa_recovery_codes
               WHERE user_id = ? AND used_at IS NULL`,
              userId
            )?.count ?? 0
        ),

      deleteRecoveryCodes: (userId) =>
        db.run(() => {
          db.write('DELETE FROM mfa_recovery_codes WHERE user_id = ?', userId)
        }),
    },

    trustedDevices: {
      create: ({ userId, tokenHash, label, expiresAt, meta }) =>
        db.run(() => {
          const id = randomUUID()
          db.write(
            `INSERT INTO trusted_devices (id, user_id, token_hash, label, ip_address, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id,
            userId,
            tokenHash,
            label,
            meta.ipAddress,
            iso(new Date()),
            iso(expiresAt)
          )
          return { id }
        }),

      findValid: ({ userId, tokenHash, at }) =>
        db.run(() =>
          db.get<{ id: string }>(
            `SELECT id FROM trusted_devices
             WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
            userId,
            tokenHash,
            iso(at)
          )
        ),

      list: (userId) =>
        db.run(() =>
          db
            .all<DeviceRow>(
              `SELECT id, user_id, label, created_at, expires_at FROM trusted_devices
               WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
               ORDER BY created_at DESC, rowid DESC`,
              userId,
              iso(new Date())
            )
            .map((row) => ({
              id: row.id,
              userId: row.user_id,
              label: row.label,
              createdAt: new Date(row.created_at),
              expiresAt: new Date(row.expires_at),
            }))
        ),

      revoke: (id, at) =>
        db.run(
          () =>
            db.write(
              `UPDATE trusted_devices SET revoked_at = ?
               WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
              iso(at),
              id,
              iso(at)
            ) === 1
        ),

      revokeAll: (userId, at) =>
        db.run(() =>
          db.write(
            `UPDATE trusted_devices SET revoked_at = ?
             WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?`,
            iso(at),
            userId,
            iso(at)
          )
        ),
    },

    passkeys: {
      list: (userId) =>
        db.run(() =>
          db
            .all<PasskeyRow>(
              'SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at, rowid',
              userId
            )
            .map(toPasskey)
        ),

      findByCredentialId: (credentialId) =>
        db.run(() => {
          const row = db.get<PasskeyRow>(
            'SELECT * FROM passkeys WHERE credential_id = ?',
            credentialId
          )
          return row && toPasskey(row)
        }),

      // The UNIQUE credential_id refuses a credential already stored.
      create: (passkey) =>
        db.run(() => {
          const row = db.get<{ id: string }>(
            `INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports,
               device_type, backed_up, name, aaguid, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (credential_id) DO NOTHING RETURNING id`,
            randomUUID(),
            passkey.userId,
            passkey.credentialId,
            passkey.publicKey,
            passkey.counter,
            json(passkey.transports),
            passkey.deviceType,
            passkey.backedUp ? 1 : 0,
            passkey.name,
            passkey.aaguid,
            iso(new Date())
          )
          return row ?? 'taken'
        }),

      updateUsage: (id, { counter, lastUsedAt, backedUp }) =>
        db.run(() => {
          db.write(
            'UPDATE passkeys SET counter = ?, last_used_at = ?, backed_up = ? WHERE id = ?',
            counter,
            iso(lastUsedAt),
            backedUp ? 1 : 0,
            id
          )
        }),

      rename: (id, name) =>
        db.run(() => {
          db.write('UPDATE passkeys SET name = ? WHERE id = ?', name, id)
        }),

      delete: (id) =>
        db.run(() => {
          db.write('DELETE FROM passkeys WHERE id = ?', id)
        }),
    },

    identities: {
      find: ({ provider, subject }) =>
        db.run(() => {
          const row = db.get<IdentityRow>(
            'SELECT * FROM identities WHERE provider = ? AND subject = ?',
            provider,
            subject
          )
          return row && toIdentity(row)
        }),

      listByUser: (userId) =>
        db.run(() =>
          db
            .all<IdentityRow>(
              'SELECT * FROM identities WHERE user_id = ? ORDER BY created_at, rowid',
              userId
            )
            .map(toIdentity)
        ),

      // The UNIQUE (provider, subject) links a provider account once.
      create: (identity) =>
        db.run(() => {
          const row = db.get<{ id: string }>(
            `INSERT INTO identities (id, user_id, provider, subject, email, tokens, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (provider, subject) DO NOTHING RETURNING id`,
            randomUUID(),
            identity.userId,
            identity.provider,
            identity.subject,
            identity.email,
            identity.tokens,
            iso(new Date())
          )
          return row ?? 'taken'
        }),

      // The tokens change only when the patch has them.
      update: (id, patch) =>
        db.run(() => {
          db.write(
            `UPDATE identities SET last_used_at = ?, email = ?,
               tokens = CASE WHEN ? THEN ? ELSE tokens END
             WHERE id = ?`,
            iso(patch.lastUsedAt),
            patch.email,
            'tokens' in patch ? 1 : 0,
            patch.tokens ?? null,
            id
          )
        }),

      delete: (id) =>
        db.run(() => {
          db.write('DELETE FROM identities WHERE id = ?', id)
        }),
    },

    // The audit log, written in the transaction of the step: an event is
    // stored with the writes it describes, or not at all.
    recordEvent: (event) =>
      db.run(() => {
        const { type, occurredAt, userId, sessionId, ...data } = event
        db.write(
          `INSERT INTO audit_events (type, user_id, session_id, occurred_at, data)
           VALUES (?, ?, ?, ?, ?)`,
          type,
          userId ?? null,
          sessionId ?? null,
          iso(occurredAt),
          json(data)
        )
      }),

    // Every call of the step is made on this provider: the database routes
    // its statements to the open transaction.
    transaction: (fn) => db.transaction(() => fn(provider)),
  }

  return provider
}
