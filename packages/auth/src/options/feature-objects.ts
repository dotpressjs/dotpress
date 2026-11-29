import type { OAuthFeature } from '../oauth/types.js'
import type { PasskeysFeature } from '../passkeys/types.js'

/** Whether a value has an `options` object and the given methods. */
const hasShape = (value: unknown, methods: readonly string[]) =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { options?: unknown }).options === 'object' &&
  methods.every(
    (method) => typeof (value as Record<string, unknown>)[method] === 'function'
  )

/** `passkeys`: a verifier created by `createPasskeys()`. */
export const resolvePasskeys = (
  input: PasskeysFeature | undefined
): PasskeysFeature | undefined => {
  if (input === undefined) return undefined
  if (
    !hasShape(input, [
      'registrationOptions',
      'verifyRegistration',
      'authenticationOptions',
      'verifyAuthentication',
    ])
  ) {
    throw new TypeError(
      'createAuth(): passkeys must be created by createPasskeys() of @dotpress/auth/passkeys.'
    )
  }
  return input
}

/** `oauth`: the clients created by `createOAuth()`. */
export const resolveOAuth = (
  input: OAuthFeature | undefined
): OAuthFeature | undefined => {
  if (input === undefined) return undefined
  if (
    !hasShape(input, ['createSecrets', 'authorizationUrl', 'callback']) ||
    !Array.isArray(input.providers)
  ) {
    throw new TypeError(
      'createAuth(): oauth must be created by createOAuth() of @dotpress/auth/oauth.'
    )
  }
  return input
}
