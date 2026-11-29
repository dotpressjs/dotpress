import { createMemoryRateLimitStore } from '@dotpress/core'
import type {
  LoginRateLimits,
  RateLimit,
  RateLimits,
  RateLimitsOptions,
  ResolvedRateLimit,
  ResolvedRateLimits,
} from '../types.js'
import { assertKnown, wholeSeconds } from './assert.js'

const DEFAULT_LOGIN_LIMITS: Required<LoginRateLimits> = {
  usernameAndIp: { max: 5, window: 60 },
  username: { max: 100, window: 60 * 60 },
  ip: false,
}

const LIMIT_OPTIONS = ['max', 'window', 'count'] satisfies (keyof RateLimit)[]

const resolveLimit = (limit: RateLimit, label: string): ResolvedRateLimit => {
  assertKnown(limit, LIMIT_OPTIONS, `${label}.`)
  if (!Number.isInteger(limit.max) || limit.max < 1) {
    throw new RangeError(
      `createAuth(): ${label}.max must be a positive integer.`
    )
  }
  const count = limit.count ?? 'attempts'
  if (count !== 'attempts' && count !== 'failures') {
    throw new TypeError(
      `createAuth(): ${label}.count must be "attempts" or "failures".`
    )
  }
  return {
    max: limit.max,
    window: wholeSeconds(`${label}.window`, limit.window, 1),
    count,
  }
}

/** The limits of a key, as a list: empty when the counter is off. */
const resolveLimits = (
  value: RateLimits,
  label: string
): readonly ResolvedRateLimit[] => {
  if (value === false) return []
  if (!Array.isArray(value)) return [resolveLimit(value as RateLimit, label)]
  if (value.length === 0) {
    throw new TypeError(
      `createAuth(): ${label} must be a limit, a non-empty list of limits, or false.`
    )
  }
  return value.map((limit, index) => resolveLimit(limit, `${label}[${index}]`))
}

export const resolveRateLimits = (
  input: RateLimitsOptions | false | undefined
): ResolvedRateLimits | undefined => {
  if (input === false) return undefined
  assertKnown(input, ['store', 'login'], 'rateLimits.')
  assertKnown(
    input?.login,
    Object.keys(DEFAULT_LOGIN_LIMITS),
    'rateLimits.login.'
  )

  const login = Object.fromEntries(
    Object.entries(DEFAULT_LOGIN_LIMITS).map(([name, fallback]) => [
      name,
      resolveLimits(
        input?.login?.[name as keyof LoginRateLimits] ?? fallback,
        `rateLimits.login.${name}`
      ),
    ])
  ) as ResolvedRateLimits['login']

  const store = input?.store ?? createMemoryRateLimitStore()
  if (
    typeof store.increment !== 'function' ||
    typeof store.reset !== 'function'
  ) {
    throw new TypeError(
      'createAuth(): rateLimits.store must have increment() and reset() methods.'
    )
  }
  const counted = Object.values(login).flat()
  if (
    counted.some((limit) => limit.count === 'failures') &&
    typeof store.peek !== 'function'
  ) {
    throw new TypeError(
      'createAuth(): rateLimits: limits with count: "failures" need a store with a peek() method.'
    )
  }

  return { store, login }
}
