import { SignJWT, jwtVerify } from 'jose'
import type {
  DataProvider,
  AuthSession,
  CreatedAccessToken,
  CreatedRefreshToken,
  IssuedTokens,
  ResolvedAuthOptions,
} from '../types.js'
import { AuthError } from './errors.js'
import { ALGORITHM, verifyWithKeys, type ImportedKeys } from './keys.js'
import { sha256, toHex } from './secrets.js'
import {
  nowInSeconds,
  type SessionClaims,
  type SessionPolicy,
} from './sessions.js'

/** Media type of the access tokens (RFC 9068). */
export const ACCESS_TOKEN_TYPE = 'at+jwt'

const toSession = (
  claims: Record<string, unknown>,
  roles: readonly string[]
): AuthSession => {
  if (
    typeof claims.sub !== 'string' ||
    claims.sub === '' ||
    typeof claims.sid !== 'string' ||
    claims.sid === ''
  ) {
    throw new AuthError('INVALID_ACCESS_TOKEN')
  }
  return {
    userId: claims.sub,
    username: typeof claims.username === 'string' ? claims.username : undefined,
    accessTokenId: typeof claims.jti === 'string' ? claims.jti : '',
    sessionId: claims.sid,
    clientId:
      typeof claims.client_id === 'string' ? claims.client_id : undefined,
    roles,
    claims,
  }
}

export interface TokenService {
  /**
   * Signs an access token and stores a new refresh token. The refresh
   * token expires after the inactivity timeout, or at the end of the
   * session. The refresh token is stored through `provider`, the one of
   * the running step.
   */
  issue(
    claims: SessionClaims,
    sessionId: string,
    provider: DataProvider
  ): Promise<IssuedTokens>
  verifyAccessToken(accessToken: string): Promise<AuthSession>
}

export const createTokenService = (
  settings: ResolvedAuthOptions,
  getKeys: () => Promise<ImportedKeys>,
  sessions: SessionPolicy
): TokenService => {
  const signAccessToken = async (
    claims: SessionClaims & { sid: string }
  ): Promise<CreatedAccessToken> => {
    const { signingKey, kid } = await getKeys()
    const accessTokenId = crypto.randomUUID()
    const issuedAt = nowInSeconds()
    // An access token never outlives its session.
    const expiresAt = Math.min(
      issuedAt + settings.accessTokenTTL,
      sessions.end(claims.auth_time, claims.client_id) ?? Infinity
    )

    const token = await new SignJWT({
      // Personal data: written on demand only.
      ...(settings.usernameClaim &&
        claims.username && { username: claims.username }),
      auth_time: claims.auth_time,
      sid: claims.sid,
      ...(claims.client_id !== undefined && { client_id: claims.client_id }),
    })
      .setProtectedHeader({ alg: ALGORITHM, typ: ACCESS_TOKEN_TYPE, kid })
      .setSubject(claims.sub)
      .setIssuer(settings.issuer)
      .setAudience(settings.audience)
      .setJti(accessTokenId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .sign(signingKey)

    return {
      accessTokenId,
      accessToken: token,
      expiresAt: new Date(expiresAt * 1000),
    }
  }

  const generateRefreshToken = async (): Promise<CreatedRefreshToken> => {
    const token = toHex(crypto.getRandomValues(new Uint8Array(128)))
    return { token, tokenHash: await sha256(token) }
  }

  return {
    async issue(claims, sessionId, provider) {
      // Every token of a session shares its identifier (`sid`).
      const access = await signAccessToken({ ...claims, sid: sessionId })
      const refreshToken = await generateRefreshToken()
      const end = sessions.end(claims.auth_time, claims.client_id)
      const refreshTokenExpiresAt = new Date(
        Math.min(
          Date.now() + sessions.lifetimes(claims.client_id).idleTimeout * 1000,
          end === undefined ? Infinity : end * 1000
        )
      )

      await provider.storeRefreshToken({
        tokenHash: refreshToken.tokenHash,
        userId: claims.sub,
        accessTokenId: access.accessTokenId,
        sessionId,
        expiresAt: refreshTokenExpiresAt,
      })

      return {
        accessToken: access.accessToken,
        refreshToken: refreshToken.token,
        accessTokenExpiresAt: access.expiresAt,
        refreshTokenExpiresAt,
        sessionExpiresAt: end === undefined ? undefined : new Date(end * 1000),
      }
    },

    async verifyAccessToken(accessToken) {
      const { verificationKeys } = await getKeys()
      try {
        const { payload } = await verifyWithKeys(
          accessToken,
          verificationKeys,
          (key) =>
            jwtVerify(accessToken, key, {
              algorithms: [ALGORITHM],
              typ: ACCESS_TOKEN_TYPE,
              issuer: settings.issuer,
              audience: settings.audience,
            })
        )
        const session = toSession(payload as Record<string, unknown>, [])
        if (!sessions.isClientAccepted(session.clientId)) {
          throw new AuthError('INVALID_ACCESS_TOKEN')
        }
        const { isSessionRevoked } = settings.dataProvider
        if (
          session.sessionId !== undefined &&
          isSessionRevoked &&
          (await isSessionRevoked.call(
            settings.dataProvider,
            session.sessionId
          ))
        ) {
          throw new AuthError('SESSION_REVOKED')
        }
        return session
      } catch (error) {
        if (error instanceof AuthError) throw error
        throw new AuthError('INVALID_ACCESS_TOKEN', { cause: error })
      }
    },
  }
}
