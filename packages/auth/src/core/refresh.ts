import { compactVerify } from 'jose'
import type {
  AuthUser,
  IssuedTokens,
  LogoutScope,
  RefreshTokenData,
  ResolvedAuthOptions,
  RevokedSession,
  TokenPair,
} from '../types.js'
import { AuthError } from './errors.js'
import { ALGORITHM, verifyWithKeys, type ImportedKeys } from './keys.js'
import { sha256 } from './secrets.js'
import { nowInSeconds, type SessionPolicy } from './sessions.js'
import { ACCESS_TOKEN_TYPE, type TokenService } from './tokens.js'

export interface RefreshService {
  refreshTokens(
    tokens: TokenPair
  ): Promise<IssuedTokens & { userId: string; user: AuthUser }>
  revokeSession(
    refreshToken: string,
    options?: { scope?: LogoutScope }
  ): Promise<RevokedSession | undefined>
}

export const createRefreshService = (
  settings: ResolvedAuthOptions,
  getKeys: () => Promise<ImportedKeys>,
  sessions: SessionPolicy,
  tokens: TokenService
): RefreshService => {
  /**
   * Handles a used refresh token presented again. Within the reuse
   * interval (counted from its first use), it is a concurrent refresh or a
   * retry after a lost response: returns, and a new token pair is issued in
   * the same session. After, the token was probably stolen: the session is
   * revoked.
   */
  const checkReuse = async (stored: RefreshTokenData): Promise<void> => {
    const usedAt = stored.usedAt?.getTime()
    if (
      usedAt !== undefined &&
      Date.now() - usedAt < settings.refreshTokenReuseInterval * 1000
    ) {
      return
    }

    const sessionId = stored.sessionId ?? undefined
    if (sessionId) {
      await settings.dataProvider.revokeSessionTokens(sessionId)
    } else {
      // Tokens stored before sessions (V1): revoke every session of the user.
      await settings.dataProvider.revokeUserTokens(stored.userId)
    }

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
    async refreshTokens({ accessToken, refreshToken }) {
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

      if (stored.isUsed) await checkReuse(stored)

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
      const authTime = claimedAuthTime ?? nowInSeconds()
      const end = sessions.end(authTime, clientId)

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
        if (stored.sessionId) {
          await settings.dataProvider.revokeSessionTokens(stored.sessionId)
        } else {
          await settings.dataProvider.revokeUserTokens(userId)
        }
        throw new AuthError('INVALID_REFRESH_TOKEN')
      }

      const issued = await tokens.issue(
        {
          sub: userId,
          username:
            typeof claims.username === 'string' ? claims.username : undefined,
          auth_time: authTime,
          client_id: clientId,
        },
        // Tokens stored before sessions (V1) start one, derived from the
        // token so that concurrent rotations land in the same session.
        stored.sessionId || stored.accessTokenId
      )
      // A token reused within the interval keeps its first use date: the
      // interval cannot be extended by presenting it again.
      if (!stored.isUsed) {
        await settings.dataProvider.markRefreshTokenAsUsed(
          refreshTokenHash,
          new Date()
        )
      }

      return { userId, user, ...issued }
    },

    async revokeSession(refreshToken, { scope = 'current' } = {}) {
      const { dataProvider } = settings
      const stored = await dataProvider.findRefreshToken(
        await sha256(refreshToken)
      )
      if (!stored) return undefined
      const sessionId = stored.sessionId || undefined

      if (scope === 'all') {
        // Logging out every device requires a token that still works.
        if (
          stored.revokedAt ||
          stored.isUsed ||
          stored.expiresAt.getTime() <= Date.now()
        ) {
          return undefined
        }
        await dataProvider.revokeUserTokens(stored.userId)
      } else if (sessionId) {
        await dataProvider.revokeSessionTokens(sessionId)
      } else {
        // Token stored before sessions (V1): its session cannot be singled out.
        await dataProvider.revokeUserTokens(stored.userId)
      }

      return { userId: stored.userId, sessionId }
    },
  }
}
