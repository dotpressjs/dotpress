import type { VerificationPurpose } from '../accounts/types.js'
import type {
  AmrValue,
  AuthMethod,
  AuthSession,
  DataProvider,
  IssuedTokens,
  RequestMeta,
  ResolvedAuthOptions,
  ResolvedSessionOptions,
  SessionRevocationReason,
  TokenSubject,
} from '../types.js'
import { AuthError } from './errors.js'
import type { RecordEvent } from './events.js'
import type { SessionPolicy } from './sessions.js'
import type { TokenService } from './tokens.js'

/**
 * Tokens a session may have started: they end with the sessions of the
 * user (`revokeAll()`), and with one of them (`revoke()`). The links sent
 * to the mailbox stay valid.
 */
const STARTED_BY_SESSIONS = [
  'email_change',
  'login_handoff',
  'mfa_challenge',
] as const satisfies readonly VerificationPurpose[]

/**
 * Invalidates the pending tokens of a user that a session may have
 * started (email changes, handoff codes, MFA challenges): the tokens do
 * not name their session, so every one of the user ends.
 */
export const invalidateStartedBySessions = async (
  provider: DataProvider,
  userId: string
) => {
  await provider.tokens?.invalidate({
    userId,
    purposes: STARTED_BY_SESSIONS,
    at: new Date(),
  })
}

/** A session to start, from a completed authentication. */
export interface SessionInput extends TokenSubject {
  method: AuthMethod
  amr: readonly AmrValue[]
  /** Impersonation: the user acting. */
  actorId?: string
  /** Lifetimes of this session, over the settings. */
  lifetimes?: Partial<ResolvedSessionOptions>
}

/**
 * Sessions: start, per-request check and revocation, with the `sessions`
 * store of the data provider when it is defined. The functions taking a
 * provider run inside a step (`RunStep`): they use its provider.
 */
export interface SessionService {
  /** Starts a session: its record, its tokens, `session.created`. */
  start(
    input: SessionInput,
    provider: DataProvider,
    record: RecordEvent
  ): Promise<IssuedTokens>
  /**
   * Revokes one session, and records `session.revoked`. But for `logout`
   * and `impersonation_ended`, what the sessions of the user may have
   * started is invalidated too (see `revokeAll()`).
   */
  revoke(
    provider: DataProvider,
    record: RecordEvent,
    session: { sessionId: string; userId?: string },
    reason: SessionRevocationReason
  ): Promise<void>
  /**
   * Revokes the sessions of a user, but `exceptSessionId`, and records
   * `session.revoked_all`. Keeping a session needs the `sessions` store.
   * What the sessions may have started ends with them: the pending email
   * changes, handoff codes and MFA challenges of the user are invalidated
   * (but for `logout`, the single logout of a session started before the
   * sessions, V1).
   */
  revokeAll(
    provider: DataProvider,
    record: RecordEvent,
    userId: string,
    reason: SessionRevocationReason,
    options?: { exceptSessionId?: string }
  ): Promise<void>
  /**
   * Checks that the session of a verified access token is active, and
   * returns it with its record (`sessions` store). Throws
   * `SESSION_REVOKED`.
   */
  check(session: AuthSession): Promise<AuthSession>
}

export const createSessionService = (
  settings: ResolvedAuthOptions,
  policy: SessionPolicy,
  tokens: TokenService
): SessionService => {
  /** Writes `lastActiveAt`, at most once per `touchInterval`. */
  const touch = async (sessionId: string, lastActiveAt: Date) => {
    const store = settings.dataProvider.sessions
    const now = Date.now()
    if (
      store &&
      now - lastActiveAt.getTime() >= settings.session.touchInterval * 1000
    ) {
      await store.update(sessionId, { lastActiveAt: new Date(now) })
    }
  }

  /** The optional per-request check of the provider. */
  const assertNotRevoked = async (sessionId: string) => {
    const { dataProvider } = settings
    if (
      dataProvider.isSessionRevoked &&
      (await dataProvider.isSessionRevoked(sessionId))
    ) {
      throw new AuthError('SESSION_REVOKED')
    }
  }

  const checkSession = async (session: AuthSession): Promise<AuthSession> => {
    const { dataProvider } = settings
    const store = dataProvider.sessions
    const stored = store && (await store.find(session.sessionId))
    if (stored) {
      if (
        stored.revokedAt ||
        stored.userId !== session.userId ||
        (stored.expiresAt && stored.expiresAt.getTime() <= Date.now())
      ) {
        throw new AuthError('SESSION_REVOKED')
      }
      // Tokens revoked by the provider (`revokeUserTokens()`,
      // `revokeSessionTokens()`) end the session at once too.
      await assertNotRevoked(session.sessionId)
      await touch(stored.id, stored.lastActiveAt)
      return { ...session, session: stored }
    }
    // Without record (store missing, or session started before it).
    await assertNotRevoked(session.sessionId)
    return session
  }

  return {
    async start(input, provider, record) {
      const sessionId = crypto.randomUUID()
      const claims = await policy.start(input, input)
      const issued = await tokens.issue(claims, sessionId, provider)
      const meta: RequestMeta | undefined = input.meta
      const now = new Date()

      await provider.sessions?.create({
        id: sessionId,
        userId: input.userId,
        clientId: input.clientId,
        method: input.method,
        amr: input.amr,
        createdAt: now,
        lastActiveAt: now,
        expiresAt: issued.sessionExpiresAt,
        mfaVerifiedAt: input.amr.includes('mfa') ? now : undefined,
        actor:
          input.actorId === undefined ? undefined : { userId: input.actorId },
        ipAddress: meta?.ipAddress ?? '',
        userAgent: meta?.userAgent ?? '',
      })
      await record({
        type: 'session.created',
        userId: input.userId,
        sessionId,
        method: input.method,
        amr: input.amr,
        ...(input.actorId !== undefined && { actorId: input.actorId }),
        ...(issued.sessionExpiresAt && { expiresAt: issued.sessionExpiresAt }),
      })
      return issued
    },

    async revoke(provider, record, { sessionId, userId }, reason) {
      const stored = await provider.sessions?.find(sessionId)
      await provider.sessions?.revoke(sessionId, reason, new Date())
      await provider.revokeSessionTokens(sessionId)
      const owner = userId ?? stored?.userId
      // The logout of the user, and the end of an impersonation, keep
      // what the sessions of the user started.
      if (
        owner !== undefined &&
        reason !== 'logout' &&
        reason !== 'impersonation_ended'
      ) {
        await invalidateStartedBySessions(provider, owner)
      }
      await record({
        type: 'session.revoked',
        ...(owner !== undefined && { userId: owner }),
        sessionId,
        reason,
      })
    },

    async revokeAll(provider, record, userId, reason, options = {}) {
      const { exceptSessionId } = options
      const store = provider.sessions
      if (exceptSessionId !== undefined && !store) {
        throw new TypeError(
          'Keeping a session while revoking the others needs dataProvider.sessions.'
        )
      }
      const revoked = await store?.revokeByUser(
        userId,
        reason,
        new Date(),
        exceptSessionId === undefined ? undefined : { exceptSessionId }
      )
      if (exceptSessionId === undefined) {
        await provider.revokeUserTokens(userId)
      } else {
        for (const id of revoked ?? []) await provider.revokeSessionTokens(id)
      }
      if (reason !== 'logout') {
        await invalidateStartedBySessions(provider, userId)
      }
      await record({
        type: 'session.revoked_all',
        userId,
        reason,
        ...(revoked && { count: revoked.length }),
        ...(exceptSessionId !== undefined && { exceptSessionId }),
      })
    },

    async check(session) {
      try {
        return await checkSession(session)
      } catch (error) {
        // Fails closed: a store error rejects the token.
        if (error instanceof AuthError) throw error
        throw new AuthError('INVALID_ACCESS_TOKEN', { cause: error })
      }
    },
  }
}
