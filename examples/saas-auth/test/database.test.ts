import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '../src/db/database.ts'
import { pruneExpired } from '../src/db/maintenance.ts'
import { createSqlDataProvider } from '../src/db/provider.ts'
import { createSqlRateLimitStore } from '../src/db/rate-limits.ts'

// The transactions of the connection, and the rate limit counters. The
// contract of the data provider is in conformance.test.ts.
let db: Database

describe('database', () => {
  beforeEach(() => {
    db = openDatabase(':memory:')
  })
  afterEach(() => db.close())

  const count = () =>
    db.get<{ n: number }>('SELECT count(*) AS n FROM organizations')?.n

  const insert = (id: string) =>
    db.run(() =>
      db.write(
        "INSERT INTO organizations (id, name, created_at) VALUES (?, ?, '2030-01-01')",
        id,
        id
      )
    )

  it('rolls back a nested transaction alone', async () => {
    await db.transaction(async () => {
      await insert('kept')
      await expect(
        db.transaction(async () => {
          await insert('discarded')
          throw new Error('nested')
        })
      ).rejects.toThrow('nested')
    })

    expect(db.all('SELECT id FROM organizations')).toEqual([{ id: 'kept' }])
  })

  it('holds the statements of other requests until the transaction ends', async () => {
    let release = () => {}
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const transaction = db.transaction(async () => {
      await insert('acme')
      await paused
      throw new Error('rollback')
    })

    // Another request: it waits, and never sees the rolled back row.
    const read = db.run(count)
    release()
    await expect(transaction).rejects.toThrow('rollback')
    expect(await read).toBe(0)
  })

  it('runs the transactions of parallel requests one after the other', async () => {
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        db.transaction(async () => {
          await insert(id)
          await insert(`${id}-2`)
        })
      )
    )

    expect(count()).toBe(6)
  })
})

describe('rate limit store', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
    db = openDatabase(':memory:')
  })
  afterEach(() => {
    vi.useRealTimers()
    db.close()
  })

  it('counts the attempts of a window, then starts again', async () => {
    const store = createSqlRateLimitStore(db)

    expect(await store.increment('login:ada', 60)).toEqual({
      count: 1,
      resetAt: new Date('2030-01-01T10:01:00Z'),
    })
    await store.increment('login:ada', 60)
    expect(await store.peek?.('login:ada')).toMatchObject({ count: 2 })

    vi.setSystemTime(new Date('2030-01-01T10:01:01Z'))
    expect(await store.peek?.('login:ada')).toBeUndefined()
    expect(await store.increment('login:ada', 60)).toMatchObject({ count: 1 })

    await store.reset('login:ada')
    expect(await store.peek?.('login:ada')).toBeUndefined()
  })

  it('counts every parallel attempt', async () => {
    const store = createSqlRateLimitStore(db)

    const states = await Promise.all(
      [1, 2, 3].map(() => store.increment('ip', 60))
    )

    expect(states.map((state) => state.count).sort()).toEqual([1, 2, 3])
  })
})

describe('SQL data provider', () => {
  beforeEach(() => {
    db = openDatabase(':memory:')
    db.write(
      `INSERT INTO users (id, email, email_verified, status, password_hash, created_at)
       VALUES ('ada', 'ada@acme.com', 1, 'active', 'old-hash', '2030-01-01')`
    )
  })
  afterEach(() => db.close())

  it('keeps a password changed since the login (compare-and-set)', async () => {
    const provider = createSqlDataProvider(db)
    const hash = () =>
      db.get<{ password_hash: string }>(
        "SELECT password_hash FROM users WHERE id = 'ada'"
      )?.password_hash

    // A password reset, after the login checked the old hash.
    db.write("UPDATE users SET password_hash = 'reset-hash' WHERE id = 'ada'")
    await provider.updatePasswordHash?.('ada', 'rehashed', 'old-hash')
    expect(hash()).toBe('reset-hash')

    await provider.updatePasswordHash?.('ada', 'rehashed', 'reset-hash')
    expect(hash()).toBe('rehashed')
  })

  it('has no user for a suspended or disabled account', async () => {
    const provider = createSqlDataProvider(db)
    expect(await provider.findUserById('ada')).toMatchObject({ id: 'ada' })
    for (const status of ['suspended', 'disabled']) {
      db.write("UPDATE users SET status = ? WHERE id = 'ada'", status)
      expect(await provider.findUserById('ada')).toBeUndefined()
    }
  })
})

describe('pruning', () => {
  beforeEach(() => {
    db = openDatabase(':memory:')
  })
  afterEach(() => db.close())

  it('deletes the rows expired or revoked for a day, and keeps the others', async () => {
    const now = new Date('2030-01-10T00:00:00.000Z')
    const hoursAgo = (hours: number) =>
      new Date(now.getTime() - hours * 3600 * 1000).toISOString()
    db.write(
      `INSERT INTO users (id, email, status, created_at)
       VALUES ('ada', 'ada@acme.com', 'active', '2030-01-01')`
    )
    db.write(
      'INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?), (?, 1, ?)',
      'ended',
      hoursAgo(1),
      'live',
      hoursAgo(-1)
    )
    const session = (
      id: string,
      expiresAt: string | null,
      revokedAt: string | null
    ) =>
      db.write(
        `INSERT INTO sessions (id, user_id, method, amr, created_at, last_active_at, expires_at,
           ip_address, user_agent, revoked_at)
         VALUES (?, 'ada', 'password', '[]', ?, ?, ?, '', '', ?)`,
        id,
        hoursAgo(48),
        hoursAgo(1),
        expiresAt,
        revokedAt
      )
    session('expired', hoursAgo(25), null)
    session('revoked', null, hoursAgo(25))
    // Revoked an hour ago: its access tokens may still be presented.
    session('recently-revoked', null, hoursAgo(1))
    session('live', hoursAgo(-24), null)
    const refreshToken = (hash: string, sessionId: string, expiresAt: string) =>
      db.write(
        `INSERT INTO refresh_tokens (token_hash, user_id, access_token_id, session_id, expires_at)
         VALUES (?, 'ada', 'jti', ?, ?)`,
        hash,
        sessionId,
        expiresAt
      )
    refreshToken('old', 'expired', hoursAgo(25))
    refreshToken('current', 'live', hoursAgo(-24))
    db.write(
      `INSERT INTO verification_tokens (id, purpose, token_hash, payload, expires_at, max_attempts, created_at)
       VALUES ('stale', 'magic_link', 'h1', '{}', ?, 5, ?), ('fresh', 'magic_link', 'h2', '{}', ?, 5, ?)`,
      hoursAgo(25),
      hoursAgo(26),
      hoursAgo(-1),
      hoursAgo(0)
    )

    expect(await pruneExpired(db, now)).toBe(5)
    const ids = (sql: string) => db.all<{ id: string }>(sql).map(({ id }) => id)
    expect(ids('SELECT key AS id FROM rate_limits')).toEqual(['live'])
    expect(ids('SELECT id FROM sessions ORDER BY id')).toEqual([
      'live',
      'recently-revoked',
    ])
    expect(ids('SELECT token_hash AS id FROM refresh_tokens')).toEqual([
      'current',
    ])
    expect(ids('SELECT id FROM verification_tokens')).toEqual(['fresh'])
  })
})
