import type { RateLimitState, RateLimitStore } from '@dotpress/core'
import { iso, type Database } from './database.ts'

interface CounterRow {
  count: number
  reset_at: string
}

const toState = (row: CounterRow): RateLimitState => ({
  count: row.count,
  resetAt: new Date(row.reset_at),
})

/**
 * Rate limit counters in the database: every instance of the API shares
 * them, unlike `createMemoryRateLimitStore()` of `@dotpress/core`. Also the
 * replay store of the SAML assertions. One upsert per attempt: a counter
 * whose window ended starts again at 1.
 */
export const createSqlRateLimitStore = (db: Database): RateLimitStore => ({
  increment: (key, windowSeconds) =>
    db.run(() => {
      const now = new Date()
      const row = db.get<CounterRow>(
        `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN reset_at > ? THEN count + 1 ELSE 1 END,
           reset_at = CASE WHEN reset_at > ? THEN reset_at ELSE excluded.reset_at END
         RETURNING count, reset_at`,
        key,
        iso(new Date(now.getTime() + windowSeconds * 1000)),
        iso(now),
        iso(now)
      )
      if (!row) throw new Error('rate_limits: the upsert returned no row.')
      return toState(row)
    }),

  reset: (key) =>
    db.run(() => {
      db.write('DELETE FROM rate_limits WHERE key = ?', key)
    }),

  peek: (key) =>
    db.run(() => {
      const row = db.get<CounterRow>(
        'SELECT count, reset_at FROM rate_limits WHERE key = ? AND reset_at > ?',
        key,
        iso(new Date())
      )
      return row && toState(row)
    }),
})
