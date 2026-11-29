import type { RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  expiration,
  issuedExpiration,
  refreshErrorResponse,
  requestMeta,
  type RouteContext,
} from './shared.js'

/** `POST /restore`: session restored from the auth cookies. */
export const registerRestoreRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const { cookies, dataProvider } = settings

  group.defineRoute({
    method: 'post',
    path: '/restore',
    meta: {
      ...ROUTE_META,
      summary: 'Restore a session from the auth cookies',
      responses: {
        401: 'Missing or invalid auth cookies.',
        403: CROSS_ORIGIN_RESPONSE,
      },
    },
    schema: (z) => ({
      response: z.object({
        userId: z.string(),
        accessToken: z.string().optional(),
        refreshToken: z.string().optional(),
        expiresIn: z.number(),
        expiresAt: z.string(),
        sessionExpiresAt: z.string().optional(),
        user: z.unknown(),
      }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      if (!cookies.enabled) return authRouteError('COOKIES_NOT_ENABLED')
      if (!cookies.accessTokenInCookie) {
        return authRouteError('ACCESS_TOKEN_NOT_IN_COOKIE')
      }

      const refreshToken = req.cookies[cookies.refreshTokenName]
      const accessToken = req.cookies[cookies.accessTokenName]
      if (!refreshToken) return authRouteError('NO_REFRESH_TOKEN')
      if (!accessToken) return authRouteError('NO_ACCESS_TOKEN')
      if (!(await auth.isCookieAuthenticationAllowed(req))) {
        return authRouteError('CROSS_ORIGIN_REQUEST')
      }

      // A valid access token restores the session as is.
      try {
        const session = await auth.verifyAccessToken(accessToken)
        const { userId } = session
        const user = await dataProvider.findUserById(userId)
        // The tokens stay in their cookies.
        if (user) {
          return {
            userId,
            ...expiration(
              new Date(Number(session.claims.exp) * 1000),
              auth.getSessionExpiresAt(session)
            ),
            user,
          }
        }
      } catch {
        // Expired or invalid: try the refresh token.
      }

      try {
        const { userId, user, ...tokens } =
          await internal.refresh.refreshTokens(
            { accessToken, refreshToken },
            { meta: requestMeta(req, requestId), logger }
          )
        auth.setAuthCookies(res, tokens)

        return { userId, ...issuedExpiration(tokens), user }
      } catch (error) {
        return refreshErrorResponse(error, 'Cannot restore session.')
      }
    },
  })
}
