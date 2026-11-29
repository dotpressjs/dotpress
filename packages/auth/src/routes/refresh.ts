import type { DotpressRequest, RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import type { ResolvedCookieOptions, TokenPair } from '../types.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  bodyField,
  bodyTokens,
  issuedExpiration,
  refreshErrorResponse,
  requestMeta,
  type RouteContext,
} from './shared.js'

/**
 * Token pair sent to the refresh route: refresh token cookie first, then
 * body fields.
 */
const extractTokens = (
  req: DotpressRequest,
  body: unknown,
  cookies: ResolvedCookieOptions
): (TokenPair & { mode: 'cookie' | 'body' }) | undefined => {
  const cookieRefreshToken = req.cookies[cookies.refreshTokenName]

  if (cookieRefreshToken) {
    const accessToken = cookies.accessTokenInCookie
      ? req.cookies[cookies.accessTokenName]
      : bodyField(body, 'accessToken')
    return accessToken
      ? { accessToken, refreshToken: cookieRefreshToken, mode: 'cookie' }
      : undefined
  }

  const accessToken = bodyField(body, 'accessToken')
  const refreshToken = bodyField(body, 'refreshToken')
  return accessToken && refreshToken
    ? { accessToken, refreshToken, mode: 'body' }
    : undefined
}

/** `POST /refresh`: rotation of a token pair. */
export const registerRefreshRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const { cookies } = settings

  group.defineRoute({
    method: 'post',
    path: '/refresh',
    meta: {
      ...ROUTE_META,
      summary: 'Rotate a token pair',
      responses: {
        401: 'Missing, invalid, expired or reused tokens.',
        403: CROSS_ORIGIN_RESPONSE,
      },
    },
    schema: (z) => ({
      body: z
        .object({
          accessToken: z.string().optional(),
          refreshToken: z.string().optional(),
        })
        .optional(),
      response: z.object({
        userId: z.string(),
        accessToken: z.string().optional(),
        refreshToken: z.string().optional(),
        expiresIn: z.number(),
        expiresAt: z.string(),
        sessionExpiresAt: z.string().optional(),
      }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const extracted = extractTokens(req, req.body, cookies)
      if (!extracted) return authRouteError('NO_TOKENS_PROVIDED')
      if (
        extracted.mode === 'cookie' &&
        !(await auth.isCookieAuthenticationAllowed(req))
      ) {
        return authRouteError('CROSS_ORIGIN_REQUEST')
      }

      try {
        const { userId, ...tokens } = await internal.refresh.refreshTokens(
          extracted,
          { meta: requestMeta(req, requestId), logger }
        )
        const inCookies = extracted.mode === 'cookie' && cookies.enabled
        if (inCookies) auth.setAuthCookies(res, tokens)
        return {
          userId,
          ...bodyTokens(cookies, tokens, inCookies),
          ...issuedExpiration(tokens),
        }
      } catch (error) {
        return refreshErrorResponse(error, 'Can not refresh tokens.')
      }
    },
  })
}
