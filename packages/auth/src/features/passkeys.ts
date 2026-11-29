import type { PasskeysFeature } from '../passkeys/types.js'
import {
  registerPasskeyLoginRoutes,
  registerPasskeyRoutes,
} from '../routes/passkeys.js'
import type { AuthFeature } from './registry.js'

/** Passkeys: login without password, registration and management. */
export const passkeysFeature: AuthFeature<PasskeysFeature> = {
  name: 'passkeys',
  resolve: (settings) => settings.passkeys,
  stores: () => [
    'passkeys.list',
    'passkeys.findByCredentialId',
    'passkeys.create',
    'passkeys.updateUsage',
    'passkeys.rename',
    'passkeys.delete',
    'tokens.create',
    'tokens.consume',
    'users.findAccount',
  ],
  routes: {
    passkeyLogin: registerPasskeyLoginRoutes,
    passkeys: registerPasskeyRoutes,
  },
}
