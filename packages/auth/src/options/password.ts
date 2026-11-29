import { createBcryptHasher, type PasswordHasher } from '../password/hasher.js'
import { resolvePasswordPolicy } from '../password/policy.js'
import type { ResolvedPasswordOptions } from '../password/service.js'
import type { PasswordOptions } from '../types.js'
import { assertKnown } from './assert.js'

const PASSWORD_OPTIONS = [
  'hasher',
  'legacyHashers',
  'policy',
  'changeRequiresMfa',
] satisfies (keyof PasswordOptions)[]

const changeRequiresMfa = (value: unknown): boolean => {
  if (value === undefined) return true
  if (typeof value !== 'boolean') {
    throw new TypeError(
      'createAuth(): password.changeRequiresMfa must be a boolean.'
    )
  }
  return value
}

const HASHER_METHODS = ['hash', 'verify', 'owns', 'needsRehash'] as const

const assertHasher = (hasher: unknown, label: string): PasswordHasher => {
  const candidate = hasher as Partial<Record<string, unknown>> | null
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof candidate.id !== 'string' ||
    HASHER_METHODS.some((method) => typeof candidate[method] !== 'function')
  ) {
    throw new TypeError(
      `createAuth(): ${label} must be a password hasher (an id, and the hash(), verify(), owns() and needsRehash() methods), such as createBcryptHasher().`
    )
  }
  return hasher as PasswordHasher
}

export const resolvePassword = (
  options: PasswordOptions | undefined
): ResolvedPasswordOptions => {
  assertKnown(options, PASSWORD_OPTIONS, 'password.')
  const hasher =
    options?.hasher === undefined
      ? createBcryptHasher()
      : assertHasher(options.hasher, 'password.hasher')
  const legacy = options?.legacyHashers ?? []
  if (!Array.isArray(legacy)) {
    throw new TypeError(
      'createAuth(): password.legacyHashers must be an array of password hashers.'
    )
  }
  return {
    hasher,
    legacyHashers: legacy.map((item, index) =>
      assertHasher(item, `password.legacyHashers[${index}]`)
    ),
    policy: resolvePasswordPolicy(options?.policy),
    changeRequiresMfa: changeRequiresMfa(options?.changeRequiresMfa),
  }
}
