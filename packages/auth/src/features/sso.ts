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
    if (!sso.options.replayStore && !settings.rateLimits) {
      throw new TypeError(
        'createAuth(): sso requires a replay store for the SAML assertions: createSso({ replayStore }), or rateLimits.'
      )
    }
    return sso
  },
  stores: () => [
    'identities.find',
    'identities.listByUser',
    'identities.create',
    'identities.update',
    'identities.delete',
    'users.findAccount',
  ],
  routes: {
    ssoDiscover: registerSsoDiscoverRoute,
    sso: registerSsoRoutes,
  },
}
