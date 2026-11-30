import { compactVerify } from 'jose'
import type {
  AuthUser,
  DataProvider,
  IssuedTokens,
  LogoutScope,
  RefreshTokenData,
  ResolvedAuthOptions,
  RevokedSession,
  SessionRevocationReason,
  TokenPair,
} from '../types.js'
import { AuthError } from './errors.js'
import type { RecordEvent, RunStep, StepContext } from './events.js'
import { ALGORITHM, verifyWithKeys, type ImportedKeys } from './keys.js'
import { sha256 } from './secrets.js'
import {
  invalidateStartedBySessions,
  type SessionService,
} from './session-service.js'
import { sessionClaimsOf, type SessionPolicy } from './sessions.js'
import { ACCESS_TOKEN_TYPE, type TokenService } from './tokens.js'

export interface RefreshService {
  refreshTokens(
    tokens: TokenPair,
    context?: StepContext
  ): Promise<IssuedTokens & { userId: string; user: AuthUser }>
  revokeSession(
    refreshToken: string,
    options?: { scope?: LogoutScope },
    context?: StepContext
  ): Promise<RevokedSession | undefined>
}

export const createRefreshService = (
  settings: ResolvedAuthOptions,
  getKeys: () => Promise<ImportedKeys>,
  sessions: SessionPolicy,
  tokens: TokenService,
  service: SessionService,
  run: RunStep
): RefreshService => {
  /**
   * Revokes the session of a stored token, or every session of its user
   * for tokens stored before sessions (V1).
   */
  const revokeOf = (
    provider: DataProvider,
    record: RecordEvent,
    stored: RefreshTokenData,
    reason: SessionRevocationReason
  ) =>
    stored.sessionId
      ? service.revoke(
          provider,
          record,
          { sessionId: stored.sessionId, userId: stored.userId },
          reason
        )
      : service.revokeAll(provider, record, stored.userId, reason)

  /**
   * Handles a used refresh token presented again. Within the reuse
   * interval (counted from its first use), it is a concurrent refresh or a
   * retry after a lost response: returns, and a new token pair is issued in
   * the same session. After, the token was probably stolen: the session is
   * revoked.
   */
  const checkReuse = async (
    stored: RefreshTokenData,
    context: StepContext
  ): Promise<void> => {
    const usedAt = stored.usedAt?.getTime()
    if (
      usedAt !== undefined &&
      Date.now() - usedAt < settings.refreshTokenReuseInterval * 1000
    ) {
      return
    }

    const sessionId = stored.sessionId ?? undefined
    await run(context, async (provider, record) => {
      if (sessionId) {
        await provider.sessions?.revoke(sessionId, 'token_reuse', new Date())
        await provider.revokeSessionTokens(sessionId)
      } else {
        // Tokens stored before sessions (V1): revoke every session of the user.
        await provider.revokeUserTokens(stored.userId)
      }
      // What the stolen session may have started ends with it.
      await invalidateStartedBySessions(provider, stored.userId)
      await record({
        type: 'session.token_reuse_detected',
        userId: stored.userId,
        ...(sessionId && { sessionId }),
        accessTokenId: stored.accessTokenId,
      })
    })

    try {
      await settings.onRefreshTokenReuse?.({
        userId: stored.userId,
        sessionId,
        accessTokenId: stored.accessTokenId,
      })
    } catch {
      // The session is revoked; a failing notification must not hide it.
    }

    throw new AuthError('REFRESH_TOKEN_REUSED')
  }

  return {
    async refreshTokens({ accessToken, refreshToken }, context = {}) {
      const { verificationKeys } = await getKeys()

      let claims: Record<string, unknown>
      let legacy: boolean
      try {
        // Signature only: the access token is usually expired here, and
        // `iss`, `aud` and `typ` are not checked, so that tokens issued
        // by V1 (or before a configuration change) are migrated. The
        // stored refresh token proves the session.
        const { payload, protectedHeader } = await verifyWithKeys(
          accessToken,
          verificationKeys,
          (key) => compactVerify(accessToken, key, { algorithms: [ALGORITHM] })
        )
        claims = JSON.parse(new TextDecoder().decode(payload)) as Record<
          string,
          unknown
        >
        legacy = protectedHeader.typ !== ACCESS_TOKEN_TYPE
      } catch (error) {
        throw new AuthError('INVALID_REFRESH_TOKEN', { cause: error })
      }

      const userId = typeof claims.sub === 'string' ? claims.sub : ''
      const clientId =
        typeof claims.client_id === 'string'
          ? claims.client_id
          : // V1 tokens carried the client in `aud`.
            legacy &&
              typeof claims.aud === 'string' &&
              settings.clients?.allowed.includes(claims.aud)
            ? claims.aud
            : undefined
      const refreshTokenHash = await sha256(refreshToken)
      const stored =
        await settings.dataProvider.findRefreshToken(refreshTokenHash)

      // Unknown token, or token presented with an access token it was not
      // issued with: nothing proves possession of the session.
      if (
        !userId ||
        !stored ||
        stored.userId !== userId ||
        stored.accessTokenId !== claims.jti ||
        stored.revokedAt ||
        // Client removed from the configuration: the session ends.
        !sessions.isClientAccepted(clientId)
      ) {
        throw new AuthError('INVALID_REFRESH_TOKEN')
      }

      if (stored.isUsed) await checkReuse(stored, context)

      // Start of the session, kept across rotations. Without it, a
      // session cannot be bounded: with an absolute timeout, it ends.
      const claimedAuthTime =
        typeof claims.auth_time === 'number' ? claims.auth_time : undefined
      if (
        claimedAuthTime === undefined &&
        sessions.lifetimes(clientId).absoluteTimeout !== undefined
      ) {
        throw new AuthError('EXPIRED_REFRESH_TOKEN')
      }
      const session = sessionClaimsOf(claims, {
        sub: userId,
        // A session of a token without it (V1) started at an unknown time:
        // never a recent authentication.
        auth_time: claimedAuthTime ?? 0,
        client_id: clientId,
      })
      const end = sessions.end(session)

      // Inactivity timeout (refresh token expiry) and absolute timeout.
      if (
        stored.expiresAt.getTime() <= Date.now() ||
        (end !== undefined && end * 1000 <= Date.now())
      ) {
        throw new AuthError('EXPIRED_REFRESH_TOKEN')
      }

      // Deleted or disabled account: the session ends.
      const user = await settings.dataProvider.findUserById(userId)
      if (!user) {
        await run(context, (provider, record) =>
          revokeOf(provider, record, stored, 'account_disabled')
        )
        throw new AuthError('INVALID_REFRESH_TOKEN')
      }

      const issued = await run(context, async (provider) => {
        const pair = await tokens.issue(
          session,
          // Tokens stored before sessions (V1) start one, derived from the
          // token so that concurrent rotations land in the same session.
          stored.sessionId || stored.accessTokenId,
          provider
        )
        // A token reused within the interval keeps its first use date: the
        // interval cannot be extended by presenting it again.
        if (!stored.isUsed) {
          await provider.markRefreshTokenAsUsed(refreshTokenHash, new Date())
        }
        return pair
      })

      return { userId, user, ...issued }
    },

    async revokeSession(
      refreshToken,
      { scope = 'current' } = {},
      context = {}
    ) {
      const stored = await settings.dataProvider.findRefreshToken(
        await sha256(refreshToken)
      )
      if (!stored) return undefined
      const sessionId = stored.sessionId || undefined

      // Logging out every device requires a token that still works, of a
      // session of the user: an impersonation session (its record names
      // the actor) cannot.
      if (scope === 'all') {
        if (
          stored.revokedAt ||
          stored.isUsed ||
          stored.expiresAt.getTime() <= Date.now()
        ) {
          return undefined
        }
        const session =
          sessionId === undefined
            ? undefined
            : await settings.dataProvider.sessions?.find(sessionId)
        if (session?.actor) throw new AuthError('IMPERSONATION_FORBIDDEN')
      }

      await run(context, (provider, record) =>
        scope === 'all'
          ? service.revokeAll(provider, record, stored.userId, 'logout_all')
          : revokeOf(provider, record, stored, 'logout')
      )
      return { userId: stored.userId, sessionId }
    },
  }
}
