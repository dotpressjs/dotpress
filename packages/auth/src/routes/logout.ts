import { unauthorizedError, type RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import { revokeSessionOf } from '../core/refresh.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  requestMeta,
  type RouteContext,
} from './shared.js'

/** `POST /logout`: revocation of the current session, or of every session. */
export const registerLogoutRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const { cookies } = settings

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
    handler: async ({ req, res, logger, requestId, auth: session }) => {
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

      const context = { meta: requestMeta(req, requestId), logger }
      const refreshToken = cookieRefreshToken || req.body?.refreshToken
      const revoked = refreshToken
        ? await internal.refresh.revokeSession(refreshToken, { scope }, context)
        : undefined

      if (!revoked && session && (scope === 'all' || session.sessionId)) {
        await internal.run(context, (provider, record) =>
          revokeSessionOf(
            provider,
            record,
            {
              userId: session.userId,
              sessionId: scope === 'all' ? undefined : session.sessionId,
            },
            'logout'
          )
        )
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
