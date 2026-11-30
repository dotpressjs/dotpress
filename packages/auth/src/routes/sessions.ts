import type { Middleware, RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import {
  forbidImpersonation,
  requireAuth,
  requireRecentAuth,
} from '../middlewares.js'
import { ROUTE_META, requestMeta, type RouteContext } from './shared.js'

/** An impersonation session neither sees nor ends the user's sessions. */
const IMPERSONATION_FORBIDDEN =
  'Impersonation session (`IMPERSONATION_FORBIDDEN`).'

/** Authentication age required by `POST /sessions/revoke-others`. */
const REVOKE_OTHERS_MAX_AGE = '10m'

/** `GET /sessions`: the active sessions of the user. */
export const registerListSessionsRoute = (
  group: RouteGroup,
  { settings }: RouteContext
) => {
  group.defineRoute({
    path: '/sessions',
    meta: {
      ...ROUTE_META,
      summary: 'Active sessions of the user, the current one flagged',
      responses: { 403: IMPERSONATION_FORBIDDEN },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (z) => ({
      response: z.array(
        z.object({
          id: z.string(),
          current: z.boolean(),
          clientId: z.string().optional(),
          method: z.string(),
          amr: z.array(z.string()),
          createdAt: z.string(),
          lastActiveAt: z.string(),
          expiresAt: z.string().optional(),
          ipAddress: z.string(),
          userAgent: z.string(),
          impersonated: z.boolean(),
        })
      ),
    }),
    handler: async ({ auth }) => {
      const sessions = await settings.dataProvider.sessions!.listByUser(
        auth.userId
      )
      return sessions.map((session) => ({
        id: session.id,
        current: session.id === auth.sessionId,
        ...(session.clientId !== undefined && { clientId: session.clientId }),
        method: session.method,
        amr: [...session.amr],
        createdAt: session.createdAt.toISOString(),
        lastActiveAt: session.lastActiveAt.toISOString(),
        ...(session.expiresAt && {
          expiresAt: session.expiresAt.toISOString(),
        }),
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
        impersonated: session.actor !== undefined,
      }))
    },
  })
}

/** `DELETE /sessions/:sessionId`: revocation of a session of the user. */
export const registerRevokeSessionRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  group.defineRoute({
    method: 'delete',
    path: '/sessions/:sessionId',
    meta: {
      ...ROUTE_META,
      summary: 'Revoke a session of the user',
      responses: {
        403: IMPERSONATION_FORBIDDEN,
        404: 'Unknown session, or session of another user (`SESSION_NOT_FOUND`).',
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (z) => ({ response: z.object({ success: z.boolean() }) }),
    handler: async ({ req, auth, logger, requestId }) => {
      const { sessionId } = req.params
      const session = await settings.dataProvider.sessions!.find(sessionId)
      if (!session || session.userId !== auth.userId || session.revokedAt) {
        return authRouteError('SESSION_NOT_FOUND')
      }
      await internal.run(
        { meta: requestMeta(req, requestId, auth.clientId), logger },
        (provider, record) =>
          internal.sessions.revoke(
            provider,
            record,
            { sessionId, userId: auth.userId },
            'user_revoked'
          )
      )
      return { success: true }
    },
  })
}

/** `POST /sessions/revoke-others`: revokes every session but the current. */
export const registerRevokeOtherSessionsRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const recentAuth: Middleware[] = settings.session
    .revokeOthersRequiresRecentAuth
    ? [requireRecentAuth({ maxAge: REVOKE_OTHERS_MAX_AGE })]
    : []

  group.defineRoute({
    method: 'post',
    path: '/sessions/revoke-others',
    meta: {
      ...ROUTE_META,
      summary: 'Revoke every session of the user but the current one',
      responses: {
        403: `Authentication older than 10 minutes (\`REAUTHENTICATION_REQUIRED\`), unless \`session.revokeOthersRequiresRecentAuth\` is \`false\`. ${IMPERSONATION_FORBIDDEN}`,
      },
    },
    middlewares: [requireAuth, forbidImpersonation, ...recentAuth],
    schema: (z) => ({ response: z.object({ success: z.boolean() }) }),
    handler: async ({ req, auth, logger, requestId }) => {
      await internal.run(
        { meta: requestMeta(req, requestId, auth.clientId), logger },
        (provider, record) =>
          internal.sessions.revokeAll(
            provider,
            record,
            auth.userId,
            'revoked_others',
            { exceptSessionId: auth.sessionId }
          )
      )
      return { success: true }
    },
  })
}
