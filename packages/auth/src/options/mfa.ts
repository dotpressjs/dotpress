import type {
  MfaOptions,
  ResolvedMfaOptions,
  TotpOptions,
} from '../mfa/types.js'
import { assertKnown, wholeSeconds } from './assert.js'

const MFA_OPTIONS = [
  'required',
  'totp',
  'email',
  'sms',
  'recoveryCodes',
  'trustedDevices',
  'maxFactors',
  'challenge',
] satisfies (keyof MfaOptions)[]

const positiveInteger = (label: string, value: unknown, fallback: number) => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new RangeError(`createAuth(): ${label} must be a positive integer.`)
  }
  return value as number
}

/** A sub-option: `false`/`undefined` (off), `true`, or an object. */
const subOptions = <T extends object>(
  label: string,
  value: T | boolean | undefined,
  known: readonly (keyof T & string)[]
): Partial<T> | undefined => {
  if (value === undefined || value === false) return undefined
  if (value === true) return {}
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(
      `createAuth(): ${label} must be a boolean or an object.`
    )
  }
  assertKnown(value, known, `${label}.`)
  return value
}

const resolveTotp = (input: TotpOptions | undefined) => {
  if (input === undefined) return undefined
  if (typeof input !== 'object' || input === null) {
    throw new TypeError('createAuth(): mfa.totp must be an object.')
  }
  assertKnown(input, ['issuer', 'digits', 'period', 'window'], 'mfa.totp.')
  if (typeof input.issuer !== 'string' || input.issuer === '') {
    throw new TypeError(
      'createAuth(): mfa.totp.issuer must be a non-empty string: the name shown by the authenticator apps.'
    )
  }
  const digits = input.digits ?? 6
  if (digits !== 6 && digits !== 8) {
    throw new TypeError('createAuth(): mfa.totp.digits must be 6 or 8.')
  }
  const window = input.window ?? 1
  if (!Number.isInteger(window) || window < 0 || window > 3) {
    throw new RangeError(
      'createAuth(): mfa.totp.window must be an integer from 0 to 3.'
    )
  }
  return {
    issuer: input.issuer,
    digits,
    period: positiveInteger('mfa.totp.period', input.period, 30),
    window,
  } as const
}

const codeOptions = (
  label: string,
  value: { ttl?: unknown } | boolean | undefined
) => {
  const options = subOptions(label, value, ['ttl'])
  return (
    options && { ttl: wholeSeconds(`${label}.ttl`, options.ttl ?? '10m', 60) }
  )
}

const resolveSms = (value: MfaOptions['sms']) => {
  const options = subOptions('mfa.sms', value, ['ttl', 'allow'])
  if (!options) return undefined
  if (options.allow !== undefined && typeof options.allow !== 'function') {
    throw new TypeError('createAuth(): mfa.sms.allow must be a function.')
  }
  return {
    ttl: wholeSeconds('mfa.sms.ttl', options.ttl ?? '10m', 60),
    allow: options.allow,
  }
}

export const resolveMfa = (
  input: MfaOptions | undefined
): ResolvedMfaOptions | undefined => {
  if (input === undefined) return undefined
  if (typeof input !== 'object' || input === null) {
    throw new TypeError('createAuth(): mfa must be an object.')
  }
  assertKnown(input, MFA_OPTIONS, 'mfa.')

  const required = input.required ?? 'when_enrolled'
  if (
    required !== 'when_enrolled' &&
    required !== 'always' &&
    typeof required !== 'function'
  ) {
    throw new TypeError(
      'createAuth(): mfa.required must be "when_enrolled", "always" or a function.'
    )
  }

  const recoveryCodes = subOptions('mfa.recoveryCodes', input.recoveryCodes, [
    'count',
  ])
  const trustedDevices = subOptions(
    'mfa.trustedDevices',
    input.trustedDevices,
    ['ttl']
  )
  const challenge = subOptions('mfa.challenge', input.challenge ?? true, [
    'ttl',
    'maxAttempts',
  ])!

  const resolved: ResolvedMfaOptions = {
    required,
    totp: resolveTotp(input.totp),
    email: codeOptions('mfa.email', input.email),
    sms: resolveSms(input.sms),
    recoveryCodes: recoveryCodes && {
      count: positiveInteger(
        'mfa.recoveryCodes.count',
        recoveryCodes.count,
        10
      ),
    },
    trustedDevices: trustedDevices && {
      ttl: wholeSeconds(
        'mfa.trustedDevices.ttl',
        trustedDevices.ttl ?? '30d',
        60
      ),
    },
    maxFactors: positiveInteger('mfa.maxFactors', input.maxFactors, 5),
    challenge: {
      ttl: wholeSeconds('mfa.challenge.ttl', challenge.ttl ?? '10m', 60),
      maxAttempts: positiveInteger(
        'mfa.challenge.maxAttempts',
        challenge.maxAttempts,
        5
      ),
    },
  }
  return resolved
}
