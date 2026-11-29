import {
  registerListSessionsRoute,
  registerRevokeOtherSessionsRoute,
  registerRevokeSessionRoute,
} from '../routes/sessions.js'
import type { AuthFeature } from './registry.js'

/** Methods of the `sessions` store. */
const SESSION_STORE_METHODS = [
  'sessions.create',
  'sessions.find',
  'sessions.listByUser',
  'sessions.update',
  'sessions.revoke',
  'sessions.revokeByUser',
] as const

/**
 * Session records: listing and revocation routes. On when the data
 * provider has a `sessions` store.
 */
export const sessionsFeature: AuthFeature<true> = {
  name: 'the sessions store',
  resolve: (settings) =>
    settings.dataProvider.sessions === undefined ? undefined : true,
  stores: () => SESSION_STORE_METHODS,
  routes: {
    sessions: registerListSessionsRoute,
    revokeSession: registerRevokeSessionRoute,
    revokeOtherSessions: registerRevokeOtherSessionsRoute,
  },
}
