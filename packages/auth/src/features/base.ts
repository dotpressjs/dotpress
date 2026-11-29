import { registerLoginRoute } from '../routes/login.js'
import { registerLogoutRoute } from '../routes/logout.js'
import { registerMeRoute } from '../routes/me.js'
import { registerRefreshRoute } from '../routes/refresh.js'
import { registerRestoreRoute } from '../routes/restore.js'
import type { AuthFeature } from './registry.js'

/** Methods of the data provider every auth service calls. */
const REQUIRED_METHODS = [
  'findUserIdentifiers',
  'findUserById',
  'storeRefreshToken',
  'findRefreshToken',
  'markRefreshTokenAsUsed',
  'revokeUserTokens',
  'revokeSessionTokens',
] as const

/** Password login, token rotation and logout: always on. */
export const baseFeature: AuthFeature<true> = {
  name: 'base',
  resolve: () => true,
  stores: () => REQUIRED_METHODS,
  routes: {
    login: registerLoginRoute,
    refresh: registerRefreshRoute,
    me: registerMeRoute,
    restore: registerRestoreRoute,
    logout: registerLogoutRoute,
  },
}
