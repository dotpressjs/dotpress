import type { RouteGroup } from '@dotpress/core'
import { requireAuth } from '../middlewares.js'
import { ROUTE_META } from './shared.js'

/** `GET /me`: the authenticated user. */
export const registerMeRoute = (group: RouteGroup) => {
  group.defineRoute({
    path: '/me',
    meta: { ...ROUTE_META, summary: 'Authenticated user' },
    middlewares: [requireAuth],
    handler: ({ user }) => user,
  })
}
