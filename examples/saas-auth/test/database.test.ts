import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '../src/db/database.ts'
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
