import { claimStores } from '../accounts/shared.js'
import { registerSsoDiscoverRoute, registerSsoRoutes } from '../routes/sso.js'
import type { SsoFeature } from '../sso/types.js'
import type { AuthFeature } from './registry.js'

/** Enterprise SSO: connections, discovery and enforcement. */
export const ssoFeature: AuthFeature<SsoFeature> = {
  name: 'sso',
  resolve(settings) {
    const { sso } = settings
    if (!sso) return undefined
    if (!settings.secrets) {
      throw new TypeError(
        'createAuth(): sso requires secrets.keys (encryption of the state cookie).'
      )
    }
    if (settings.redirects.length === 0) {
      throw new TypeError(
        'createAuth(): sso requires redirects.allowed (the pages the flows end on).'
      )
    }
    if (!settings.rateLimits) {
      throw new TypeError(
        'createAuth(): sso requires rateLimits (single use of the state): its store keeps the states already used. Turn off the limits one by one instead of rateLimits: false.'
      )
    }
    return sso
  },
  stores: (_sso, settings) => [
    'identities.find',
    'identities.listByUser',
    'identities.create',
    'identities.update',
    'identities.delete',
    'users.findAccount',
    // A login linked to an existing account claims it when unverified.
    ...claimStores(settings.dataProvider),
  ],
  routes: {
    ssoDiscover: registerSsoDiscoverRoute,
    sso: registerSsoRoutes,
  },
}
