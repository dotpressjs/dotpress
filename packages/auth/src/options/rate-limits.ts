import { createMemoryRateLimitStore } from '@dotpress/core'
import type {
  RateLimit,
  RateLimits,
  RateLimitsOptions,
  ResolvedRateLimit,
  ResolvedRateLimits,
} from '../types.js'
import { assertKnown, wholeSeconds } from './assert.js'

/** Default limits of each group, by key. */
const DEFAULT_LIMITS = {
  login: {
    usernameAndIp: { max: 5, window: 60 },
    username: { max: 100, window: 60 * 60 },
    ip: false,
  },
  signUp: {
    ip: { max: 5, window: 60 * 60 },
    email: { max: 3, window: 60 * 60 },
  },
  emailRequests: {
    email: { max: 3, window: 60 * 60 },
    ip: { max: 10, window: 60 * 60 },
  },
  tokenChecks: { ip: { max: 10, window: 15 * 60 } },
  // Wrong codes and passwords, under a ceiling of attempts: a `failures`
  // counter is read before the check and written after it, so parallel
  // attempts can exceed it; the `attempts` counter is atomic.
  stepUp: {
    user: [
      { max: 10, window: 15 * 60, count: 'failures' },
      { max: 30, window: 15 * 60 },
    ],
  },
  mfa: {
    sendCode: { max: 5, window: 15 * 60 },
    verify: [
      { max: 10, window: 15 * 60, count: 'failures' },
      { max: 30, window: 15 * 60 },
    ],
    enrollIp: { max: 10, window: 60 * 60 },
    phoneNumber: { max: 3, window: 60 * 60 },
  },
  passkeys: { ip: { max: 30, window: 15 * 60 } },
  oauth: {
    ip: { max: 30, window: 15 * 60 },
    callbackIp: { max: 30, window: 15 * 60 },
  },
  sso: {
    ip: { max: 30, window: 15 * 60 },
    callbackIp: { max: 30, window: 15 * 60 },
  },
} as const satisfies Record<
  Exclude<keyof RateLimitsOptions, 'store'>,
  Record<string, RateLimits>
>

type Group = keyof typeof DEFAULT_LIMITS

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
  const groups = Object.keys(DEFAULT_LIMITS) as Group[]
  assertKnown(input, ['store', ...groups], 'rateLimits.')

  const store = input?.store ?? createMemoryRateLimitStore()
  if (
    typeof store.increment !== 'function' ||
    typeof store.reset !== 'function'
  ) {
    throw new TypeError(
      'createAuth(): rateLimits.store must have increment() and reset() methods.'
    )
  }

  const resolveGroup = (group: Group) => {
    const defaults: Record<string, RateLimits> = DEFAULT_LIMITS[group]
    const values = input?.[group] as Record<string, RateLimits> | undefined
    assertKnown(values, Object.keys(defaults), `rateLimits.${group}.`)
    const resolved = Object.fromEntries(
      Object.entries(defaults).map(([key, fallback]) => [
        key,
        resolveLimits(values?.[key] ?? fallback, `rateLimits.${group}.${key}`),
      ])
    )
    // A `failures` limit needs `peek()`. The default ones (stepUp) are
    // checked by the features that use them.
    const configured = Object.keys(values ?? {}).flatMap(
      (key) => resolved[key]!
    )
    if (
      configured.some((limit) => limit.count === 'failures') &&
      typeof store.peek !== 'function'
    ) {
      throw new TypeError(
        'createAuth(): rateLimits: limits with count: "failures" need a store with a peek() method.'
      )
    }
    return resolved
  }

  return {
    store,
    ...Object.fromEntries(groups.map((group) => [group, resolveGroup(group)])),
  } as unknown as ResolvedRateLimits
}
