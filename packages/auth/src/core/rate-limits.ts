import type { RateLimitState, RateLimitStore } from '@dotpress/core'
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

/** Seconds until the window of a counter ends, at least 1. */
const waitOf = (state: RateLimitState) =>
  Math.max(Math.ceil((state.resetAt.getTime() - Date.now()) / 1000), 1)

/**
 * Counts an attempt: increments the `attempts` counters (atomic, so that
 * parallel attempts cannot pass), reads the `failures` ones. Returns the
 * seconds to wait when a limit is reached (else 0), and whether this
 * attempt crossed a limit.
 *
 * An attempt already refused (a counter at its limit, read with `peek()`
 * when the store has it) increments nothing more: it creates no counter,
 * so that cheap refused requests cannot push the live counters out of a
 * bounded store (memory store).
 */
export const countAttempt = async (
  store: RateLimitStore,
  counters: readonly Counter[]
): Promise<{ retryAfter: number; crossed: boolean }> => {
  let retryAfter = 0
  let crossed = false
  if (store.peek) {
    for (const { key, limit } of counters) {
      let state = await store.peek(key)
      if (state === undefined || state.count < limit.max) continue
      if (limit.count === 'attempts' && state.count === limit.max) {
        // The attempt over the limit is counted once, atomically: it is
        // the one that crosses it.
        state = await store.increment(key, limit.window)
        if (state.count <= limit.max) continue
        if (state.count === limit.max + 1) crossed = true
      }
      retryAfter = Math.max(retryAfter, waitOf(state))
    }
    if (retryAfter > 0) return { retryAfter, crossed }
  }
  for (const { key, limit } of counters) {
    const failures = limit.count === 'failures'
    const state = failures
      ? await store.peek!(key)
      : await store.increment(key, limit.window)
    if (state === undefined) continue
    if (failures ? state.count >= limit.max : state.count > limit.max) {
      if (!failures && state.count === limit.max + 1) crossed = true
      // Refused: the next counters are not created.
      return { retryAfter: waitOf(state), crossed }
    }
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
