import type {
  ResolvedEmailChangeOptions,
  ResolvedHandoffOptions,
  ResolvedMagicLinkOptions,
  ResolvedEmailVerificationOptions,
  ResolvedPasswordResetOptions,
  ResolvedSignUpOptions,
} from '../accounts/types.js'
import { claimStores } from '../accounts/shared.js'
import {
  registerChangeEmailRoute,
  registerExchangeHandoffRoute,
  registerRequestMagicLinkRoute,
  registerVerifyMagicLinkRoute,
  registerChangePasswordRoute,
  registerConfirmEmailChangeRoute,
  registerForgotPasswordRoute,
  registerResendVerificationRoute,
  registerResetPasswordRoute,
  registerSignUpRoute,
  registerVerifyEmailRoute,
} from '../routes/accounts.js'
import type { ResolvedAuthOptions } from '../types.js'
import type { AuthFeature } from './registry.js'

const LINK_TOKENS = ['tokens.create', 'tokens.find', 'tokens.consume'] as const

/** A feature sending links needs `messages` and `links`. */
const needsMessages = (name: string, settings: ResolvedAuthOptions) => {
  if (!settings.messages || !settings.links) {
    throw new TypeError(
      `createAuth(): ${name} requires messages (messages.send()) and links (links.baseUrl or links.build()).`
    )
  }
}

/**
 * A feature checking current passwords counts the wrong ones with
 * `rateLimits.stepUp`: its default `failures` limit needs `peek()`.
 */
export const needsPeek = (name: string, settings: ResolvedAuthOptions) => {
  const limits = settings.rateLimits
  if (
    limits?.stepUp.user.some((limit) => limit.count === 'failures') &&
    typeof limits.store.peek !== 'function'
  ) {
    throw new TypeError(
      `createAuth(): ${name} counts wrong passwords with rateLimits.stepUp (count: "failures"), which needs a store with a peek() method: set rateLimits.stepUp.user with count: "attempts", or use a store with peek().`
    )
  }
}

/** `POST /sign-up`. */
export const signUpFeature: AuthFeature<ResolvedSignUpOptions> = {
  name: 'signUp',
  resolve(settings) {
    if (!settings.signUp) return undefined
    needsMessages('signUp', settings)
    return settings.signUp
  },
  stores: () => ['users.findByEmail', 'users.create', 'tokens.create'],
  routes: { signUp: registerSignUpRoute },
}

/** `POST /email/verify` and `POST /email/resend`. */
export const emailVerificationFeature: AuthFeature<ResolvedEmailVerificationOptions> =
  {
    name: 'emailVerification',
    resolve(settings) {
      if (!settings.emailVerification) return undefined
      needsMessages('emailVerification', settings)
      return settings.emailVerification
    },
    stores: (_options, settings) => [
      'users.findAccount',
      'users.findByEmail',
      ...LINK_TOKENS,
      // The sessions opened before the proof end with their links.
      'tokens.invalidate',
      // A link opened without the verifier of the sign-up claims the
      // account: its password and credentials are removed.
      ...claimStores(settings.dataProvider),
    ],
    routes: {
      verifyEmail: registerVerifyEmailRoute,
      resendVerification: registerResendVerificationRoute,
    },
  }

/** `POST /password/forgot` and `POST /password/reset`. */
export const passwordResetFeature: AuthFeature<ResolvedPasswordResetOptions> = {
  name: 'passwordReset',
  resolve(settings) {
    if (!settings.passwordReset) return undefined
    needsMessages('passwordReset', settings)
    return settings.passwordReset
  },
  stores: (_options, settings) => [
    'users.findAccount',
    'users.findByEmail',
    ...LINK_TOKENS,
    'tokens.invalidate',
    // A reset claims an unverified account before setting the password.
    ...claimStores(settings.dataProvider),
  ],
  routes: {
    forgotPassword: registerForgotPasswordRoute,
    resetPassword: registerResetPasswordRoute,
  },
}

/** `POST /password/change`: on when the provider has `users.setPasswordHash()`. */
export const passwordChangeFeature: AuthFeature<true> = {
  name: 'the password change route',
  resolve(settings) {
    if (!settings.dataProvider.users?.setPasswordHash) return undefined
    needsPeek('the password change route', settings)
    return true
  },
  stores: () => ['users.findAccount', 'users.setPasswordHash'],
  routes: { changePassword: registerChangePasswordRoute },
}

/** `POST /email/change` and `POST /email/change/confirm`. */
export const emailChangeFeature: AuthFeature<ResolvedEmailChangeOptions> = {
  name: 'emailChange',
  resolve(settings) {
    if (!settings.emailChange) return undefined
    needsMessages('emailChange', settings)
    needsPeek('emailChange', settings)
    return settings.emailChange
  },
  stores: (_options, settings) => [
    'users.findAccount',
    'users.findByEmail',
    'users.setEmail',
    ...LINK_TOKENS,
    'tokens.invalidate',
    ...(settings.dataProvider.trustedDevices
      ? ['trustedDevices.revokeAll']
      : []),
  ],
  routes: {
    changeEmail: registerChangeEmailRoute,
    confirmEmailChange: registerConfirmEmailChangeRoute,
  },
}

/** `POST /magic-link` and `POST /magic-link/verify`. */
export const magicLinkFeature: AuthFeature<ResolvedMagicLinkOptions> = {
  name: 'magicLink',
  resolve(settings) {
    if (!settings.magicLink) return undefined
    needsMessages('magicLink', settings)
    return settings.magicLink
  },
  stores: (options, settings) => [
    'users.findAccount',
    'users.findByEmail',
    ...(options.signUp ? ['users.create'] : []),
    ...LINK_TOKENS,
    'tokens.invalidate',
    // An unverified account is claimed: its password and credentials are
    // removed.
    ...claimStores(settings.dataProvider),
  ],
  routes: {
    requestMagicLink: registerRequestMagicLinkRoute,
    verifyMagicLink: registerVerifyMagicLinkRoute,
  },
}

/** `POST /token`: exchange of the handoff codes. */
export const handoffFeature: AuthFeature<ResolvedHandoffOptions> = {
  name: 'handoff',
  resolve: (settings) => settings.handoff,
  stores: () => ['users.findAccount', ...LINK_TOKENS],
  routes: { exchangeHandoff: registerExchangeHandoffRoute },
}
