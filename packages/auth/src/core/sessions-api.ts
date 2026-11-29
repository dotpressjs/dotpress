import type { Duration } from '@dotpress/core'
import { wholeSeconds } from '../options/assert.js'
import type {
  AmrValue,
  IssuedTokens,
  RequestMeta,
  ResolvedAuthOptions,
  SessionRevocationReason,
  StoredSession,
} from '../types.js'
import type { RunStep } from './events.js'
import type { SessionService } from './session-service.js'

/** Input of `auth.sessions.impersonate()`. */
export interface ImpersonateOptions {
  /** The user acting: support staff, an administrator. */
  actorId: string
  /** The user impersonated. */
  userId: string
  /** Lifetime of the session: it cannot be refreshed beyond. */
  absoluteTimeout: Duration
  /** `client_id` claim. Must be allowed by the `clients` setting. */
  clientId?: string
  /** The request starting the session, for its record and its events. */
  meta?: RequestMeta
}

/** `auth.sessions`: listing and revocation of the sessions of the users. */
export interface SessionsService {
  /**
   * Active sessions of a user, newest first. Needs the `sessions` store
   * of the data provider.
   */
  list(userId: string): Promise<StoredSession[]>
  /** Revokes a session. Defaults to the `admin` reason. */
  revoke(sessionId: string, reason?: SessionRevocationReason): Promise<void>
  /**
   * Revokes every session of a user, but `exceptSessionId` (which needs
   * the `sessions` store). Defaults to the `admin` reason.
   */
  revokeAll(
    userId: string,
    reason?: SessionRevocationReason,
    options?: { exceptSessionId?: string }
  ): Promise<void>
  /**
   * Records a recent authentication of a session (password confirmed
   * again, second factor): `requireRecentAuth()` accepts it. Its
   * authentication methods are added to the session; `mfa` sets
   * `mfaVerifiedAt`. Needs the `sessions` store.
   */
  markReauthenticated(
    sessionId: string,
    options: { amr: readonly AmrValue[] }
  ): Promise<void>
  /**
   * Starts a session of `userId` for `actorId` (support staff): the tokens
   * carry the `act` claim (RFC 8693), `ctx.auth.actor` is set, and the
   * session ends after `absoluteTimeout`.
   */
  impersonate(options: ImpersonateOptions): Promise<IssuedTokens>
  /** Ends an impersonation session (`impersonation_ended`). */
  endImpersonation(sessionId: string): Promise<void>
}

const nonEmpty = (fn: string, name: string, value: unknown) => {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${fn}: ${name} must be a non-empty string.`)
  }
}

export const createSessionsApi = (
  settings: ResolvedAuthOptions,
  service: SessionService,
  run: RunStep
): SessionsService => {
  const storeFor = (fn: string) => {
    const store = settings.dataProvider.sessions
    if (!store) {
      throw new TypeError(
        `${fn} needs the sessions store (dataProvider.sessions).`
      )
    }
    return store
  }

  return {
    async list(userId) {
      nonEmpty('auth.sessions.list()', 'userId', userId)
      return storeFor('auth.sessions.list()').listByUser(userId)
    },

    async revoke(sessionId, reason = 'admin') {
      nonEmpty('auth.sessions.revoke()', 'sessionId', sessionId)
      await run({}, (provider, record) =>
        service.revoke(provider, record, { sessionId }, reason)
      )
    },

    async revokeAll(userId, reason = 'admin', options = {}) {
      nonEmpty('auth.sessions.revokeAll()', 'userId', userId)
      await run({}, (provider, record) =>
        service.revokeAll(provider, record, userId, reason, options)
      )
    },

    async markReauthenticated(sessionId, { amr }) {
      const store = storeFor('auth.sessions.markReauthenticated()')
      const session = await store.find(sessionId)
      if (!session || session.revokedAt) {
        throw new TypeError(
          `auth.sessions.markReauthenticated(): no active session "${sessionId}".`
        )
      }
      const now = new Date()
      await store.update(sessionId, {
        reauthenticatedAt: now,
        amr: [...new Set([...session.amr, ...amr])],
        ...(amr.includes('mfa') && { mfaVerifiedAt: now }),
      })
    },

    async impersonate({ actorId, userId, absoluteTimeout, clientId, meta }) {
      nonEmpty('auth.sessions.impersonate()', 'actorId', actorId)
      nonEmpty('auth.sessions.impersonate()', 'userId', userId)
      const lifetime = wholeSeconds(
        'absoluteTimeout',
        absoluteTimeout,
        1,
        'auth.sessions.impersonate()'
      )
      return run({ meta }, (provider, record) =>
        service.start(
          {
            userId,
            clientId,
            meta,
            method: 'impersonation',
            amr: [],
            actorId,
            lifetimes: {
              absoluteTimeout: lifetime,
              idleTimeout: Math.min(lifetime, settings.session.idleTimeout),
            },
          },
          provider,
          record
        )
      )
    },

    async endImpersonation(sessionId) {
      nonEmpty('auth.sessions.endImpersonation()', 'sessionId', sessionId)
      await run({}, (provider, record) =>
        service.revoke(provider, record, { sessionId }, 'impersonation_ended')
      )
    },
  }
}
