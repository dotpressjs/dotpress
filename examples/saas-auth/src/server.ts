// The Node.js entry: @hono/node-server serves the app.
import { honoAdapter } from '@dotpress/adapter-hono/node'
import { hashPassword } from '@dotpress/auth'
import { createAuthMessages } from '@dotpress/auth/messages'
import { createConsoleLogger } from '@dotpress/core'
import { createConsoleProvider, createMailer } from '@dotpress/mailer'
import { createSaasApp } from './app.ts'
import { oauthProvidersOf } from './auth.ts'
import { nodeClientIp } from './client-ip.ts'
import { loadConfig } from './config.ts'
import { openDatabase } from './db/database.ts'
import { pruneExpired } from './db/maintenance.ts'
import { createTenantStore } from './db/tenants.ts'
import { createSecretCipher } from './secret-cipher.ts'

const config = loadConfig()
const logger = createConsoleLogger()
for (const warning of config.warnings) logger.warn(warning)

const db = openDatabase(config.databasePath)

// Optional administrator account, to try impersonation and the audit log.
if (config.admin) {
  const tenants = createTenantStore(db, createSecretCipher([config.secretKey]))
  if (!(await tenants.findUserByEmail(config.admin.email))) {
    await tenants.createUser({
      email: config.admin.email,
      passwordHash: await hashPassword(config.admin.password),
      emailVerified: true,
      role: 'admin',
    })
  }
}

// The expired rows, at startup, then every hour.
const prune = () =>
  pruneExpired(db).catch((error: unknown) => {
    logger.error({ err: error }, 'pruning the expired rows failed')
  })
await prune()
const pruning = setInterval(() => void prune(), 60 * 60 * 1000)
pruning.unref()

// Prints the emails, links and codes included, instead of sending them:
// replace the provider with the one of your email service.
const mailer = createMailer({
  provider: createConsoleProvider({ body: true }),
  from: 'SaaS example <noreply@example.com>',
})

const app = await createSaasApp({
  // The client address: behind the TRUSTED_PROXIES, from X-Forwarded-For.
  adapter: honoAdapter({ getIp: nodeClientIp(config.trustedProxies) }),
  db,
  keys: config.keys,
  secretKey: config.secretKey,
  apiUrl: config.apiUrl,
  appUrl: config.appUrl,
  rpId: config.rpId,
  messages: createAuthMessages({ mailer }),
  sendInvitation: async ({ to, organization, role, url }) => {
    await mailer.sendMessage({
      to,
      subject: `Join ${organization}`,
      text: `You are invited to join ${organization} as ${role}. Accept the invitation, within 7 days: ${url}`,
    })
  },
  oauthProviders: oauthProvidersOf(config),
  logger,
})
await app.listen(config.port)
logger.info(`SaaS API: ${config.apiUrl}`)

// Waits for pending requests, then closes the database.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    clearInterval(pruning)
    void app.close().then(() => db.close())
  })
}
