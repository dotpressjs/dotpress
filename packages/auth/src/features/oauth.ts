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
    return oauth
  },
  stores: (oauth) => [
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
      ? ['users.setPasswordHash', 'users.markEmailVerified']
      : []),
  ],
  routes: {
    oauth: registerOAuthRoutes,
    identities: registerIdentityRoutes,
  },
}
