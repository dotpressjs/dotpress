import { SignJWT, jwtVerify } from 'jose'
import type {
  AuthSession,
  CreatedAccessToken,
  CreatedRefreshToken,
  DataProvider,
  IssuedTokens,
  ResolvedAuthOptions,
} from '../types.js'
import { AuthError } from './errors.js'
import { ALGORITHM, verifyWithKeys, type ImportedKeys } from './keys.js'
import { sha256, toHex } from './secrets.js'
import {
  RESERVED_CLAIMS,
  nowInSeconds,
  sessionClaimsOf,
  type SessionClaims,
  type SessionPolicy,
} from './sessions.js'

/** Media type of the access tokens (RFC 9068). */
export const ACCESS_TOKEN_TYPE = 'at+jwt'

const toSession = (claims: Record<string, unknown>): AuthSession => {
  if (
    typeof claims.sub !== 'string' ||
    claims.sub === '' ||
    typeof claims.sid !== 'string' ||
    claims.sid === '' ||
    typeof claims.auth_time !== 'number'
  ) {
    throw new AuthError('INVALID_ACCESS_TOKEN')
  }
  const clientId =
    typeof claims.client_id === 'string' ? claims.client_id : undefined
  const session = sessionClaimsOf(claims, {
    sub: claims.sub,
    auth_time: claims.auth_time,
    client_id: clientId,
  })
  return {
    userId: claims.sub,
    username: session.username,
    accessTokenId: typeof claims.jti === 'string' ? claims.jti : '',
    sessionId: claims.sid,
    clientId,
    roles: [],
    claims,
    method: session.auth_method,
    amr: session.amr,
    authTime: new Date(claims.auth_time * 1000),
    actor: session.act && { userId: session.act.sub },
    session: undefined,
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
  /**
   * Verifies the signature, the claims and the client of an access token.
   * Revocation is checked by the session service.
   */
  verifyAccessToken(accessToken: string): Promise<AuthSession>
}

export const createTokenService = (
  settings: ResolvedAuthOptions,
  getKeys: () => Promise<ImportedKeys>,
  sessions: SessionPolicy
): TokenService => {
  /** Claims of the `claims` setting, without the reserved names. */
  const customClaims = async (claims: SessionClaims, sessionId: string) => {
    if (!settings.claims) return {}
    const custom = await settings.claims({
      userId: claims.sub,
      clientId: claims.client_id,
      method: claims.auth_method,
      session: {
        id: sessionId,
        method: claims.auth_method,
        amr: claims.amr,
        actor: claims.act && { userId: claims.act.sub },
      },
    })
    const reserved = Object.keys(custom).filter((name) =>
      RESERVED_CLAIMS.has(name)
    )
    if (reserved.length > 0) {
      throw new TypeError(
        `claims(): ${reserved.map((name) => `"${name}"`).join(', ')} ${reserved.length > 1 ? 'are reserved claims' : 'is a reserved claim'}.`
      )
    }
    return custom
  }

  const signAccessToken = async (
    claims: SessionClaims,
    sessionId: string
  ): Promise<CreatedAccessToken> => {
    const { signingKey, kid } = await getKeys()
    const accessTokenId = crypto.randomUUID()
    const issuedAt = nowInSeconds()
    // An access token never outlives its session.
    const expiresAt = Math.min(
      issuedAt + settings.accessTokenTTL,
      sessions.end(claims) ?? Infinity
    )

    const token = await new SignJWT({
      ...(await customClaims(claims, sessionId)),
      // Personal data: written on demand only.
      ...(settings.usernameClaim &&
        claims.username && { username: claims.username }),
      auth_time: claims.auth_time,
      sid: sessionId,
      ...(claims.client_id !== undefined && { client_id: claims.client_id }),
      auth_method: claims.auth_method,
      amr: claims.amr,
      ...(claims.act && { act: claims.act }),
      ...(claims.sexp !== undefined && { sexp: claims.sexp }),
      ...(claims.sidle !== undefined && { sidle: claims.sidle }),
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
      const access = await signAccessToken(claims, sessionId)
      const refreshToken = await generateRefreshToken()
      const end = sessions.end(claims)
      const refreshTokenExpiresAt = new Date(
        Math.min(
          Date.now() + sessions.idleTimeout(claims) * 1000,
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
        sessionId,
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
        const session = toSession(payload as Record<string, unknown>)
        if (!sessions.isClientAccepted(session.clientId)) {
          throw new AuthError('INVALID_ACCESS_TOKEN')
        }
        return session
      } catch (error) {
        if (error instanceof AuthError) throw error
        throw new AuthError('INVALID_ACCESS_TOKEN', { cause: error })
      }
    },
  }
}
