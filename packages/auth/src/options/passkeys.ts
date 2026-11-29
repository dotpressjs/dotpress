import type { PasskeysFeature } from '../passkeys/types.js'

const METHODS = [
  'registrationOptions',
  'verifyRegistration',
  'authenticationOptions',
  'verifyAuthentication',
] as const

/** `passkeys`: a verifier created by `createPasskeys()`. */
export const resolvePasskeys = (
  input: PasskeysFeature | undefined
): PasskeysFeature | undefined => {
  if (input === undefined) return undefined
  if (
    typeof input !== 'object' ||
    input === null ||
    typeof input.options !== 'object' ||
    METHODS.some((method) => typeof input[method] !== 'function')
  ) {
    throw new TypeError(
      'createAuth(): passkeys must be created by createPasskeys() of @dotpress/auth/passkeys.'
    )
  }
  return input
}
