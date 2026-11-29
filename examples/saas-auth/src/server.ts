// The Node.js entry: @hono/node-server serves the app.
import { honoAdapter } from '@dotpress/adapter-hono/node'
import { hashPassword } from '@dotpress/auth'
import { createAuthMessages } from '@dotpress/auth/messages'
import { createConsoleLogger } from '@dotpress/core'
import { createConsoleProvider, createMailer } from '@dotpress/mailer'
import { createSaasApp } from './app.ts'
import { oauthProvidersOf } from './auth.ts'
import { loadConfig } from './config.ts'
import { openDatabase } from './db/database.ts'
import { createTenantStore } from './db/tenants.ts'

const config = loadConfig()
const logger = createConsoleLogger()
for (const warning of config.warnings) logger.warn(warning)

const db = openDatabase(config.databasePath)

// Optional administrator account, to try impersonation and the audit log.
if (config.admin) {
  const tenants = createTenantStore(db)
  if (!(await tenants.findUserByEmail(config.admin.email))) {
    await tenants.createUser({
      email: config.admin.email,
      passwordHash: await hashPassword(config.admin.password),
      emailVerified: true,
      role: 'admin',
    })
  }
}

// Prints the emails, links and codes included, instead of sending them:
// replace the provider with the one of your email service.
const mailer = createMailer({
  provider: createConsoleProvider({ body: true }),
  from: 'SaaS example <noreply@example.com>',
})

const app = await createSaasApp({
  adapter: honoAdapter(),
  db,
  keys: config.keys,
  secretKey: config.secretKey,
  apiUrl: config.apiUrl,
  appUrl: config.appUrl,
  rpId: config.rpId,
  messages: createAuthMessages({ mailer }),
  oauthProviders: oauthProvidersOf(config),
  logger,
})
await app.listen(config.port)
logger.info(`SaaS API: ${config.apiUrl}`)

// Waits for pending requests, then closes the database.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => db.close())
  })
}
