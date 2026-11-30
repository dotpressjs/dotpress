import { claimStores } from '../accounts/shared.js'
import type { OAuthFeature } from '../oauth/types.js'
import { registerIdentityRoutes, registerOAuthRoutes } from '../routes/oauth.js'
import type { AuthFeature } from './registry.js'

/** OAuth logins and linked identities. */
export const oauthFeature: AuthFeature<OAuthFeature> = {
  name: 'oauth',
  resolve(settings) {
    const { oauth } = settings
    if (!oauth) return undefined
    if (!settings.secrets) {
      throw new TypeError(
        'createAuth(): oauth requires secrets.keys (encryption of the state cookie).'
      )
    }
    if (settings.redirects.length === 0) {
      throw new TypeError(
        'createAuth(): oauth requires redirects.allowed (the pages the flows end on).'
      )
    }
    if (!settings.rateLimits) {
      throw new TypeError(
        'createAuth(): oauth requires rateLimits (single use of the state): its store keeps the states already used. Turn off the limits one by one instead of rateLimits: false.'
      )
    }
    return oauth
  },
  stores: (oauth, settings) => [
    'identities.find',
    'identities.listByUser',
    'identities.create',
    'identities.update',
    'identities.delete',
    'users.findByEmail',
    'users.findAccount',
    ...(oauth.options.signUp ? ['users.create'] : []),
    // A link by email claims an unverified account.
    ...(oauth.options.linking === 'verified_email'
      ? claimStores(settings.dataProvider)
      : []),
  ],
  routes: {
    oauth: registerOAuthRoutes,
    identities: registerIdentityRoutes,
  },
}
