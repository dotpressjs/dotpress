import type { ResolvedMfaOptions } from '../mfa/types.js'
import {
  registerMfaChallengeRoutes,
  registerMfaFactorRoutes,
  registerStepUpRoutes,
  registerTrustedDeviceRoutes,
} from '../routes/mfa.js'
import { needsPeek } from './accounts.js'
import type { AuthFeature } from './registry.js'

/** Second factors, step-up and trusted devices. */
export const mfaFeature: AuthFeature<ResolvedMfaOptions> = {
  name: 'mfa',
  resolve(settings) {
    const { mfa } = settings
    if (!mfa) return undefined
    if (!mfa.totp && !mfa.email && !mfa.sms && !settings.passkeys) {
      throw new TypeError(
        'createAuth(): mfa needs at least one factor: mfa.totp, mfa.email, mfa.sms or passkeys.'
      )
    }
    if ((mfa.email || mfa.sms) && !settings.messages) {
      throw new TypeError(
        'createAuth(): mfa.email and mfa.sms require messages (messages.send()).'
      )
    }
    if (mfa.sms && !settings.messages!.channels.includes('sms')) {
      throw new TypeError(
        'createAuth(): mfa.sms requires messages that deliver SMS: createAuthMessages({ mailer, sms }), or messages.channels with "sms".'
      )
    }
    if ((mfa.totp || mfa.recoveryCodes) && !settings.secrets) {
      throw new TypeError(
        'createAuth(): mfa.totp and mfa.recoveryCodes require secrets.keys (encryption of the TOTP secrets, hashes of the recovery codes).'
      )
    }
    needsPeek('mfa', settings)
    const limits = settings.rateLimits
    if (
      limits?.mfa.verify.some((limit) => limit.count === 'failures') &&
      typeof limits.store.peek !== 'function'
    ) {
      throw new TypeError(
        'createAuth(): mfa counts wrong codes with rateLimits.mfa.verify (count: "failures"), which needs a store with a peek() method: set rateLimits.mfa.verify with count: "attempts", or use a store with peek().'
      )
    }
    return mfa
  },
  stores: (mfa) => [
    'mfa.listFactors',
    'mfa.createFactor',
    'mfa.verifyFactor',
    'mfa.setPrimary',
    'mfa.deleteFactor',
    'mfa.touchFactor',
    'mfa.replaceRecoveryCodes',
    'mfa.useRecoveryCode',
    'mfa.countRecoveryCodes',
    'mfa.deleteRecoveryCodes',
    'tokens.create',
    'tokens.find',
    'tokens.consume',
    'tokens.recordFailedAttempt',
    'tokens.update',
    'users.findAccount',
    'sessions.find',
    'sessions.update',
    ...(mfa.trustedDevices
      ? [
          'trustedDevices.create',
          'trustedDevices.findValid',
          'trustedDevices.list',
          'trustedDevices.revoke',
          'trustedDevices.revokeAll',
        ]
      : []),
  ],
  routes: {
    mfaChallenge: registerMfaChallengeRoutes,
    mfaFactors: registerMfaFactorRoutes,
    stepUp: registerStepUpRoutes,
    trustedDevices: (group, context) => {
      if (context.internal.mfa?.trustedDevices) {
        registerTrustedDeviceRoutes(group, context)
      }
    },
  },
}
