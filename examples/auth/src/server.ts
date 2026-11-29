import { expressAdapter } from '@dotpress/adapter-express'
import { hashPassword } from '@dotpress/auth'
import { createConsoleProvider, createMailer } from '@dotpress/mailer'
import { createNotesApp } from './app.ts'
import { loadKeys } from './keys.ts'
import { createStore } from './store.ts'

const port = Number(process.env.PORT ?? 3000)

const { generated, ...keys } = loadKeys()
if (generated) {
  console.warn(
    'JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are not set: using a temporary key pair, the tokens stop working at restart.'
  )
}

const store = createStore()
// Optional administrator account, to try the /admin routes.
if (process.env.ADMIN_PASSWORD) {
  await store.users.create({
    email: process.env.ADMIN_EMAIL ?? 'admin@example.com',
    passwordHash: await hashPassword(process.env.ADMIN_PASSWORD),
    role: 'admin',
    emailVerified: true,
  })
}

// Prints the emails, links included, instead of sending them: replace the
// provider with the one of your email service (SMTP, Amazon SES, Resend…).
const mailer = createMailer({
  provider: createConsoleProvider({ body: true }),
  from: 'Notes <noreply@example.com>',
})

const app = await createNotesApp({
  adapter: expressAdapter(),
  keys,
  store,
  issuer: process.env.JWT_ISSUER ?? `http://localhost:${port}`,
  appUrl: process.env.APP_URL ?? 'http://localhost:5173',
  mailer,
})
await app.listen(port)
console.log(`Notes API: http://localhost:${port}`)
console.log(`API reference: http://localhost:${port}/docs`)

// Waits for pending requests, then runs the onClose hooks of the plugins.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close())
}
