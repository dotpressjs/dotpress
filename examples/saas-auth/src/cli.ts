// Maintenance commands, run on the server against the database of the app:
//
//   npm run cli -- sso:unenforce <orgId>
import { existsSync } from 'node:fs'
import { DEFAULT_DATABASE_PATH } from './config.ts'
import { openDatabase } from './db/database.ts'
import { unenforceSso } from './db/maintenance.ts'

const [command, orgId] = process.argv.slice(2)
if (command !== 'sso:unenforce' || !orgId) {
  console.error('Usage: npm run cli -- sso:unenforce <orgId>')
  process.exit(2)
}

const path = process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH
if (!existsSync(path)) {
  console.error(`No database at ${path}: set DATABASE_PATH.`)
  process.exit(1)
}
const db = openDatabase(path)
try {
  if (await unenforceSso(db, orgId)) {
    console.log(
      `${orgId}: SSO is no longer enforced. The addresses of its domain log in with their password again; an owner fixes the connection, logs in with it, and enforces it again.`
    )
  } else {
    console.error(`${orgId}: no such organization, or its SSO is not enforced.`)
    process.exitCode = 1
  }
} finally {
  db.close()
}
