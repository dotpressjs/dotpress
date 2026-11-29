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
 * seconds to wait when a limit is reached (else 0), and whether this
 * attempt crossed a limit.
 */
export const countAttempt = async (
  store: RateLimitStore,
  counters: readonly Counter[]
): Promise<{ retryAfter: number; crossed: boolean }> => {
  let retryAfter = 0
  let crossed = false
  for (const { key, limit } of counters) {
    const failures = limit.count === 'failures'
    const state = failures
      ? await store.peek!(key)
      : await store.increment(key, limit.window)
    if (state === undefined) continue
    if (failures ? state.count >= limit.max : state.count > limit.max) {
      retryAfter = Math.max(
        retryAfter,
        Math.ceil((state.resetAt.getTime() - Date.now()) / 1000),
        1
      )
    }
    if (!failures && state.count === limit.max + 1) crossed = true
  }
  return { retryAfter, crossed }
}

/**
 * Counts a failed attempt in the `failures` counters. Returns whether it
 * reached a limit.
 */
export const countFailure = async (
  store: RateLimitStore,
  counters: readonly Counter[]
): Promise<boolean> => {
  let crossed = false
  for (const { key, limit } of counters) {
    if (limit.count !== 'failures') continue
    const state = await store.increment(key, limit.window)
    if (state.count === limit.max) crossed = true
  }
  return crossed
}

export const resetCounters = async (
  store: RateLimitStore,
  counters: readonly Counter[]
) => {
  for (const { key } of counters) await store.reset(key)
}
