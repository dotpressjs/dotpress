import { unauthorizedError, type RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  type RouteContext,
} from './shared.js'

/** `POST /logout`: revocation of the current session, or of every session. */
export const registerLogoutRoute = (
  group: RouteGroup,
  { auth, settings }: RouteContext
) => {
  const { cookies, dataProvider } = settings

  group.defineRoute({
    method: 'post',
    path: '/logout',
    meta: {
      ...ROUTE_META,
      summary: 'Revoke the current session, or every session of the user',
      responses: {
        401: '`scope: "all"` without a valid refresh token or access token.',
        403: CROSS_ORIGIN_RESPONSE,
      },
    },
    schema: (z) => ({
      body: z
        .object({
          refreshToken: z.string().optional(),
          scope: z.enum(['current', 'all']).optional(),
        })
        .optional(),
    }),
    // The session is proven by the refresh token (cookie, then body), or
    // by the access token: an expired access token does not prevent a
    // logout.
    handler: async ({ req, res, auth: session }) => {
      const scope = req.body?.scope ?? 'current'
      const cookieRefreshToken = cookies.enabled
        ? req.cookies[cookies.refreshTokenName]
        : undefined
      if (
        cookieRefreshToken &&
        !(await auth.isCookieAuthenticationAllowed(req))
      ) {
        return authRouteError('CROSS_ORIGIN_REQUEST')
      }

      const refreshToken = cookieRefreshToken || req.body?.refreshToken
      const revoked = refreshToken
        ? await auth.revokeSession(refreshToken, { scope })
        : undefined

      if (!revoked && session) {
        if (scope === 'all') {
          await dataProvider.revokeUserTokens(session.userId)
        } else if (session.sessionId) {
          await dataProvider.revokeSessionTokens(session.sessionId)
        }
      } else if (!revoked && scope === 'all') {
        // Logging out every device requires proving the identity.
        return unauthorizedError()
      }

      // Idempotent (RFC 7009): an unknown or missing token still logs the
      // client out.
      auth.clearAuthCookies(res)
      return { success: true }
    },
  })
}
