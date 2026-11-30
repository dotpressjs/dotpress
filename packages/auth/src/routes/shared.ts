import {
  internalError,
  type DotpressRequest,
  type DotpressResponse,
} from '@dotpress/core'
import type * as z from 'zod'
import type { LoginResult } from '../accounts/login.js'
import type { Auth, AuthInternals } from '../auth.js'
import { AuthError, authRouteError } from '../core/errors.js'
import type { MfaChallenge } from '../mfa/types.js'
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

/**
 * Key of the IP rate limits: never empty, so that a limit always counts.
 * Without a client address (no `getIp` behind a proxy, local requests),
 * every client shares the `unknown` counter.
 */
export const rateLimitIp = (req: DotpressRequest) => req.ip?.trim() || 'unknown'

/**
 * The cookie mode sets the auth cookies: a request of another origin is
 * refused (login CSRF). `undefined` when the request may go on.
 */
export const refuseCrossOriginCookieMode = async (
  auth: Pick<Auth, 'isCookieAuthenticationAllowed'>,
  req: DotpressRequest,
  mode: 'body' | 'cookie' | undefined
) =>
  mode === 'cookie' && !(await auth.isCookieAuthenticationAllowed(req))
    ? authRouteError('CROSS_ORIGIN_REQUEST')
    : undefined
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

/** The answer of a route that starts a session, or asks a second factor. */
export const loginResponse = (zod: typeof z) =>
  zod.union([
    zod.object({
      /** `authenticated`: a session started. */
      status: zod.literal('authenticated'),
      userId: zod.string(),
      accessToken: zod.string().optional(),
      refreshToken: zod.string().optional(),
      expiresIn: zod.number(),
      expiresAt: zod.string(),
      sessionExpiresAt: zod.string().optional(),
      /** With `rememberDevice` in body mode: skips the next challenges. */
      trustedDeviceToken: zod.string().optional(),
    }),
    zod.object({
      /** `mfa_required`: `POST /mfa/verify` with a code starts the session. */
      status: zod.literal('mfa_required'),
      challengeToken: zod.string(),
      expiresAt: zod.string(),
      factors: zod.array(
        zod.object({
          id: zod.string(),
          type: zod.enum(['totp', 'email', 'sms']),
          label: zod.string().nullable(),
          primary: zod.boolean(),
          hint: zod.string().optional(),
        })
      ),
      passkey: zod.boolean(),
      recoveryCode: zod.boolean(),
    }),
  ])

/** The answer of a challenge. */
export const mfaRequired = (challenge: MfaChallenge) => ({
  status: 'mfa_required' as const,
  challengeToken: challenge.challengeToken,
  expiresAt: challenge.expiresAt.toISOString(),
  factors: challenge.factors.map(({ hint, ...factor }) => ({
    ...factor,
    ...(hint !== undefined && { hint }),
  })),
  passkey: challenge.passkey,
  recoveryCode: challenge.recoveryCode,
})

/** The answer of a login result: tokens in the body or the cookies. */
export const loginAnswer = (
  { auth, settings }: Pick<RouteContext, 'auth' | 'settings'>,
  res: DotpressResponse,
  result: LoginResult,
  mode: 'body' | 'cookie' | undefined
) => {
  if (result.status === 'mfa_required') return mfaRequired(result.challenge)
  const { cookies } = settings
  const inCookies = mode === 'cookie' && cookies.enabled
  if (inCookies) auth.setAuthCookies(res, result.tokens)
  return {
    status: result.status,
    userId: result.userId,
    ...bodyTokens(cookies, result.tokens, inCookies),
    ...issuedExpiration(result.tokens),
  }
}

/** The trusted device token of a login: body, else cookie. */
export const trustedDeviceTokenOf = (
  req: DotpressRequest,
  cookies: ResolvedCookieOptions,
  fromBody: string | undefined
): string | undefined =>
  fromBody ??
  (cookies.enabled ? req.cookies[cookies.trustedDeviceName] : undefined)

/** Sets the cookie of a trusted device, sent to the auth routes only. */
export const setTrustedDeviceCookie = (
  res: DotpressResponse,
  cookies: ResolvedCookieOptions,
  token: string,
  maxAge: number
) => {
  const { httpOnly, secure, domain, refreshTokenPath } = cookies
  res.setCookie(cookies.trustedDeviceName, token, {
    httpOnly,
    secure,
    domain,
    path: refreshTokenPath,
    sameSite: cookies.refreshTokenSameSite,
    maxAge,
  })
}
