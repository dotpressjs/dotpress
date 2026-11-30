import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from 'node:sqlite'

/**
 * The SQLite database of the app, over `node:sqlite` (built in Node.js).
 *
 * One connection serves every request. Its statements are synchronous: a
 * statement, or a few of them in `atomic()`, never interleave with another
 * request. A transaction of `transaction()` spans awaits instead: while it
 * is open, `run()` holds the statements of the other requests until it
 * ends, so that they neither see its writes nor get rolled back with it.
 * The code awaited inside the transaction, at any depth, runs at once.
 */
export interface Database {
  /** Rows of a query, typed by the caller. */
  all<T>(sql: string, ...params: SQLInputValue[]): T[]
  /** First row of a query, or undefined. */
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined
  /** Runs a statement, and returns the number of rows it changed. */
  write(sql: string, ...params: SQLInputValue[]): number
  /** Runs synchronous statements together: all of them, or none. */
  atomic<T>(fn: () => T): T
  /** Runs `fn` once no transaction of another request is open. */
  run<T>(fn: () => T): Promise<T>
  /**
   * Runs `fn` in a transaction: committed when it resolves, rolled back
   * when it throws. Nested calls use savepoints.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>
  close(): void
}

/** The transaction open in an async context, while it is. */
interface TransactionScope {
  active: boolean
}

/** A JSON value of a TEXT column. */
export const json = (value: unknown) => JSON.stringify(value)

/** A date of a TEXT column: ISO 8601, which sorts as text. */
export const iso = (date: Date) => date.toISOString()

export const isoOrNull = (date: Date | null | undefined) =>
  date ? date.toISOString() : null

export const dateOrNull = (value: string | null) =>
  value === null ? null : new Date(value)

export const dateOrUndefined = (value: string | null) =>
  value === null ? undefined : new Date(value)

/** A UNIQUE constraint failed (SQLITE_CONSTRAINT_UNIQUE, primary keys too). */
export const isUniqueViolation = (error: unknown) =>
  error instanceof Error &&
  'errcode' in error &&
  (error.errcode === 2067 || error.errcode === 1555)

const schema = readFileSync(new URL('schema.sql', import.meta.url), 'utf8')

/**
 * Opens the database (`:memory:` in the tests) and applies the schema.
 * Foreign keys are enforced.
 */
export const openDatabase = (path: string): Database => {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const sqlite = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  if (path !== ':memory:') {
    // Readers do not block the writer; a writer of another process waits
    // up to 5 seconds instead of failing at once.
    sqlite.exec('PRAGMA journal_mode = WAL')
    sqlite.exec('PRAGMA busy_timeout = 5000')
  }
  sqlite.exec(schema)

  // Each statement is compiled once.
  const statements = new Map<string, StatementSync>()
  const prepare = (sql: string) => {
    let statement = statements.get(sql)
    if (!statement) {
      statement = sqlite.prepare(sql)
      statements.set(sql, statement)
    }
    return statement
  }

  const scopes = new AsyncLocalStorage<TransactionScope>()
  /** Resolves when the open transaction ends. */
  let open: Promise<void> | undefined
  let savepoints = 0

  const inTransaction = () => scopes.getStore()?.active === true

  const withSavepoint = async <T>(fn: () => Promise<T>): Promise<T> => {
    const name = `nested_${++savepoints}`
    sqlite.exec(`SAVEPOINT ${name}`)
    try {
      const result = await fn()
      sqlite.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      sqlite.exec(`ROLLBACK TO ${name}`)
      sqlite.exec(`RELEASE ${name}`)
      throw error
    }
  }

  return {
    all: <T>(sql: string, ...params: SQLInputValue[]) =>
      prepare(sql).all(...params) as T[],

    get: <T>(sql: string, ...params: SQLInputValue[]) =>
      prepare(sql).get(...params) as T | undefined,

    write: (sql, ...params) => Number(prepare(sql).run(...params).changes),

    atomic: (fn) => {
      sqlite.exec('SAVEPOINT atomic')
      try {
        const result = fn()
        sqlite.exec('RELEASE atomic')
        return result
      } catch (error) {
        sqlite.exec('ROLLBACK TO atomic')
        sqlite.exec('RELEASE atomic')
        throw error
      }
    },

    run: async (fn) => {
      // No await between the last check and fn(): no transaction can
      // start in between.
      while (open && !inTransaction()) await open
      return fn()
    },

    transaction: async (fn) => {
      if (inTransaction()) return withSavepoint(fn)
      while (open) await open
      let end = () => {}
      open = new Promise((resolve) => {
        end = resolve
      })
      const scope: TransactionScope = { active: true }
      try {
        // IMMEDIATE takes the write lock at once: a transaction that reads,
        // then writes, never fails with SQLITE_BUSY when another process
        // wrote in between (it waits busy_timeout to start instead).
        sqlite.exec('BEGIN IMMEDIATE')
        const result = await scopes.run(scope, fn)
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        if (sqlite.isTransaction) sqlite.exec('ROLLBACK')
        throw error
      } finally {
        // Tasks started inside, still running, now wait like the others.
        scope.active = false
        open = undefined
        end()
      }
    },

    close: () => sqlite.close(),
  }
}
