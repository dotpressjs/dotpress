import type { RateLimitStore } from '@dotpress/core'
import type { ResolvedRateLimit } from '../types.js'
import { sha256 } from './secrets.js'

/** One window of a rate limit, with the key of its counter. */
export interface Counter {
  readonly key: string
  readonly limit: ResolvedRateLimit
}

/**
 * Counters of a value (a username, an IP address…) for its limits. The
 * value is hashed: bounded key size, and no personal data in the store.
 */
export const countersOf = async (
  scope: string,
  limits: readonly ResolvedRateLimit[],
  value: string
): Promise<Counter[]> => {
  if (limits.length === 0) return []
  const hash = await sha256(value)
  return limits.map((limit) => ({
    key: `dotpress:${scope}:${limit.window}${limit.count === 'failures' ? ':failures' : ''}:${hash}`,
    limit,
  }))
}

/**
 * Counts an attempt: increments the `attempts` counters (atomic, so that
 * parallel attempts cannot pass), reads the `failures` ones. Returns the
 * seconds to wait when a limit is reached, else 0.
 */
export const countAttempt = async (
  store: RateLimitStore,
  counters: readonly Counter[]
): Promise<number> => {
  let retryAfter = 0
  for (const { key, limit } of counters) {
    const state =
      limit.count === 'failures'
        ? await store.peek!(key)
        : await store.increment(key, limit.window)
    const blocked =
      state !== undefined &&
      (limit.count === 'failures'
        ? state.count >= limit.max
        : state.count > limit.max)
    if (blocked) {
      retryAfter = Math.max(
        retryAfter,
        Math.ceil((state.resetAt.getTime() - Date.now()) / 1000),
        1
      )
    }
  }
  return retryAfter
}

/** Counts a failed attempt in the `failures` counters. */
export const countFailure = async (
  store: RateLimitStore,
  counters: readonly Counter[]
) => {
  for (const { key, limit } of counters) {
    if (limit.count === 'failures') await store.increment(key, limit.window)
  }
}

export const resetCounters = async (
  store: RateLimitStore,
  counters: readonly Counter[]
) => {
  for (const { key } of counters) await store.reset(key)
}
