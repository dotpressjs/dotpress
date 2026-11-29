import { describeDataProvider } from '@dotpress/auth/conformance'
import { openDatabase, type Database } from '../src/db/database.ts'
import { createSqlDataProvider } from '../src/db/provider.ts'
import { createTenantStore } from '../src/db/tenants.ts'

// The contract of @dotpress/auth over the SQL provider: every store and
// method, with the parallel calls that must leave one winner.
let db: Database | undefined

const database = () => {
  if (!db) throw new Error('reset() opens the database.')
  return db
}

describeDataProvider({
  name: 'SQL data provider',
  create: () => createSqlDataProvider(database()),
  // A fresh database per test.
  reset: () => {
    db?.close()
    db = openDatabase(':memory:')
  },
  // The foreign keys need real users.
  seedUser: async ({ email }) => {
    const { id } = await createTenantStore(database()).createUser({
      email,
      passwordHash: null,
      emailVerified: true,
    })
    return { userId: id }
  },
  features: {
    sessions: true,
    users: true,
    tokens: true,
    mfa: true,
    trustedDevices: true,
    passkeys: true,
    identities: true,
    transaction: true,
    recordEvent: true,
    isSessionRevoked: true,
  },
})
