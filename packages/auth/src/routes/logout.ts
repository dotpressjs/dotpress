import { unauthorizedError, type RouteGroup } from '@dotpress/core'
import { authRouteError, routeErrorOf } from '../core/errors.js'
import type { RevokedSession } from '../types.js'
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
        403: `\`scope: "all"\` from an impersonation session (\`IMPERSONATION_FORBIDDEN\`). ${CROSS_ORIGIN_RESPONSE}`,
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
      // A support agent ends the impersonation, not the sessions of the
      // user.
      if (scope === 'all' && session?.actor) {
        return authRouteError('IMPERSONATION_FORBIDDEN')
      }

      const context = { meta: requestMeta(req, requestId), logger }
      const refreshToken = cookieRefreshToken || req.body?.refreshToken
      let revoked: RevokedSession | undefined
      try {
        revoked = refreshToken
          ? await internal.refresh.revokeSession(
              refreshToken,
              { scope },
              context
            )
          : undefined
      } catch (error) {
        return routeErrorOf(error)
      }

      if (!revoked && session) {
        await internal.run(context, (provider, record) =>
          scope === 'all'
            ? internal.sessions.revokeAll(
                provider,
                record,
                session.userId,
                'logout_all'
              )
            : internal.sessions.revoke(
                provider,
                record,
                { sessionId: session.sessionId, userId: session.userId },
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
