import { assertKnown } from '../options/assert.js'
import type { PasswordHasher } from './hasher.js'

/**
 * Rules of the passwords chosen by the users (sign-up, reset, change),
 * following NIST SP 800-63B: a length, no composition rules.
 */
export interface PasswordPolicyOptions {
  /** Minimum length, in characters. Defaults to 8. */
  minLength?: number
  /**
   * Maximum length, in characters. Defaults to 128. The bcrypt hasher
   * also limits passwords to 72 bytes.
   */
  maxLength?: number
  /**
   * Rejects passwords containing the username, or the local part of the
   * email address (case-insensitive, identifiers of 3 characters or more).
   * Defaults to `true`.
   */
  forbidIdentifier?: boolean
  /**
   * Whether a password appeared in a data breach, for example with the
   * k-anonymity API of Have I Been Pwned. Not checked by default.
   */
  isCompromised?: (password: string) => boolean | Promise<boolean>
}

/** Rule a password breaks, in `PasswordCheck` and `WEAK_PASSWORD` errors. */
export type PasswordRule =
  | 'min_length'
  | 'max_length'
  | 'contains_identifier'
  | 'compromised'
  /** Password change: the new password is the current one. */
  | 'same_as_current'

export type PasswordCheck =
  { valid: true } | { valid: false; rule: PasswordRule }

/** Identifiers of the account, that the password must not contain. */
export interface PasswordIdentifiers {
  email?: string | undefined
  username?: string | undefined
}

export interface ResolvedPasswordPolicy {
  minLength: number
  maxLength: number
  forbidIdentifier: boolean
  isCompromised: PasswordPolicyOptions['isCompromised']
}

const POLICY_OPTIONS = [
  'minLength',
  'maxLength',
  'forbidIdentifier',
  'isCompromised',
] satisfies (keyof PasswordPolicyOptions)[]

export const resolvePasswordPolicy = (
  policy: PasswordPolicyOptions = {}
): ResolvedPasswordPolicy => {
  assertKnown(policy, POLICY_OPTIONS, 'password.policy.')
  const { minLength = 8, maxLength = 128, forbidIdentifier = true } = policy
  for (const [name, value] of [
    ['minLength', minLength],
    ['maxLength', maxLength],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(
        `createAuth(): password.policy.${name} must be a positive integer.`
      )
    }
  }
  if (maxLength < minLength) {
    throw new RangeError(
      'createAuth(): password.policy.maxLength must be at least minLength.'
    )
  }
  if (
    policy.isCompromised !== undefined &&
    typeof policy.isCompromised !== 'function'
  ) {
    throw new TypeError(
      'createAuth(): password.policy.isCompromised must be a function.'
    )
  }
  return {
    minLength,
    maxLength,
    forbidIdentifier,
    isCompromised: policy.isCompromised,
  }
}

/** Identifiers of 3 characters or more, lowercased. */
const identifierParts = ({ email, username }: PasswordIdentifiers) =>
  [email?.split('@')[0], username]
    .map((value) => value?.trim().toLowerCase() ?? '')
    .filter((value) => value.length >= 3)

/**
 * Checks a normalized password against the policy, and against the
 * longest password the hasher reads.
 */
export const checkPassword = async (
  policy: ResolvedPasswordPolicy,
  hasher: PasswordHasher,
  password: string,
  identifiers: PasswordIdentifiers = {}
): Promise<PasswordCheck> => {
  const length = [...password].length
  if (length < policy.minLength) return { valid: false, rule: 'min_length' }
  if (
    length > policy.maxLength ||
    (hasher.maxBytes !== undefined &&
      new TextEncoder().encode(password).length > hasher.maxBytes)
  ) {
    return { valid: false, rule: 'max_length' }
  }
  if (policy.forbidIdentifier) {
    const lower = password.toLowerCase()
    if (identifierParts(identifiers).some((part) => lower.includes(part))) {
      return { valid: false, rule: 'contains_identifier' }
    }
  }
  if (await policy.isCompromised?.(password)) {
    return { valid: false, rule: 'compromised' }
  }
  return { valid: true }
}
