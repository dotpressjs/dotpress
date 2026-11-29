import { internalError, type DotpressRequest } from '@dotpress/core'
import type { Auth, AuthInternals } from '../auth.js'
import { AuthError, authRouteError } from '../core/errors.js'
import type {
  IssuedTokens,
  RequestMeta,
  ResolvedAuthOptions,
  ResolvedCookieOptions,
  TokenPair,
} from '../types.js'

/** What the routes of the plugin are registered with. */
export interface RouteContext {
  auth: Auth
  /** Read after the setup of the service (cookie path bound). */
  settings: ResolvedAuthOptions
  internal: AuthInternals
}

export const ROUTE_META = { tags: ['auth'] }

/** Cookie routes refuse requests from other origins. */
export const CROSS_ORIGIN_RESPONSE =
  'Cross-origin request in cookie mode (`CROSS_ORIGIN_REQUEST`, see cookies.trustedOrigins).'

const LOCAL_IPS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '::ffff',
  '::ffff:127.0.0.1',
])

/** Client IP address for login events (empty for local requests). */
export const clientIp = (req: DotpressRequest) =>
  req.ip && !LOCAL_IPS.has(req.ip) ? req.ip : ''

/** The request of an event. */
export const requestMeta = (
  req: DotpressRequest,
  requestId: string,
  clientId?: string
): RequestMeta => ({
  ipAddress: clientIp(req),
  userAgent: req.header('user-agent') ?? '',
  requestId,
  clientId,
})

export const bodyField = (body: unknown, key: string): string | undefined => {
  if (typeof body !== 'object' || body === null) return undefined
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

export const refreshErrorResponse = (error: unknown, fallback: string) => {
  if (error instanceof AuthError) {
    if (error.code === 'EXPIRED_REFRESH_TOKEN') {
      return authRouteError('EXPIRED_REFRESH_TOKEN')
    }
    return authRouteError('INVALID_REFRESH_TOKEN')
  }
  return internalError(fallback)
}

/**
 * Expiration fields of the responses: access token, and session when an
 * absolute timeout applies.
 */
export const expiration = (
  accessTokenExpiresAt: Date,
  sessionExpiresAt?: Date
) => ({
  expiresIn: Math.max(
    0,
    Math.ceil((accessTokenExpiresAt.getTime() - Date.now()) / 1000)
  ),
  expiresAt: accessTokenExpiresAt.toISOString(),
  ...(sessionExpiresAt && {
    sessionExpiresAt: sessionExpiresAt.toISOString(),
  }),
})

export const issuedExpiration = (tokens: IssuedTokens) =>
  expiration(tokens.accessTokenExpiresAt, tokens.sessionExpiresAt)

/**
 * Tokens returned in the response body. Tokens set as cookies are never
 * returned, so that the JavaScript of the page cannot read them: the
 * refresh token always is a cookie in cookie mode, the access token only
 * with `accessTokenInCookie`.
 */
export const bodyTokens = (
  cookies: ResolvedCookieOptions,
  tokens: TokenPair,
  inCookies: boolean
): Partial<TokenPair> => {
  if (!inCookies) {
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    }
  }
  return cookies.accessTokenInCookie ? {} : { accessToken: tokens.accessToken }
}
