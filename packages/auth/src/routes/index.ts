import type { RouteGroup } from '@dotpress/core'
import { requireAuth } from '../middlewares.js'
import { registerLoginRoute } from './login.js'
import { registerLogoutRoute } from './logout.js'
import { registerRefreshRoute } from './refresh.js'
import { registerRestoreRoute } from './restore.js'
import { ROUTE_META, type RouteContext } from './shared.js'

/** Registers the routes of the plugin under its prefix. */
export const registerRoutes = (group: RouteGroup, context: RouteContext) => {
  registerLoginRoute(group, context)
  registerRefreshRoute(group, context)

  group.defineRoute({
    path: '/me',
    meta: { ...ROUTE_META, summary: 'Authenticated user' },
    middlewares: [requireAuth],
    handler: ({ user }) => user,
  })

  registerRestoreRoute(group, context)
  registerLogoutRoute(group, context)
}
