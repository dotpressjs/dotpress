import { honoAdapter } from '@dotpress/adapter-hono/node'
import { createAuthMessages } from '@dotpress/auth/messages'
import { createMailer, createMemoryProvider } from '@dotpress/mailer'
import { createMemoryLogger } from '@dotpress/testing'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createSaasApp } from '../src/app.ts'
import { generateKeys, loadConfig } from '../src/config.ts'
import { openDatabase } from '../src/db/database.ts'
import { PASSWORD } from './support.ts'

// The app served by Node.js (@hono/node-server), reached over HTTP, with
// the settings of development and the emails of server.ts, kept in memory.
const outbox = createMemoryProvider()
const mailer = createMailer({ provider: outbox, from: 'noreply@example.com' })
let baseUrl: string
let close: () => Promise<void>

beforeAll(async () => {
  const db = openDatabase(':memory:')
  const config = loadConfig({ PORT: '0' })
  const app = await createSaasApp({
    adapter: honoAdapter(),
    db,
    keys: config.keys,
    secretKey: config.secretKey,
    apiUrl: config.apiUrl,
    appUrl: config.appUrl,
    rpId: config.rpId,
    messages: createAuthMessages({ mailer }),
    oauthProviders: [],
    logger: createMemoryLogger(),
  })
  const { port } = await app.listen(0, '127.0.0.1')
  baseUrl = `http://127.0.0.1:${port}`
  close = async () => {
    await app.close()
    db.close()
  }
})

afterAll(() => close())

const post = async (path: string, body: unknown, accessToken?: string) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify(body),
  })
  return { res, body: (await res.json()) as Record<string, string> }
}

it('signs up, logs in and creates an organization over HTTP', async () => {
  await post('/auth/sign-up', { email: 'ada@acme.com', password: PASSWORD })
  // The link of the email opens the page of the front-end.
  const link = await vi.waitFor(() => {
    const [mail] = outbox.sent
    const url = mail?.text.match(
      /http:\/\/localhost:5173\/verify-email\?[^\s\]]+/
    )
    if (!url) throw new Error('No verification email yet.')
    return new URL(url[0])
  })
  const token = link.searchParams.get('token')
  expect((await post('/auth/email/verify', { token })).res.status).toBe(200)

  const login = await post('/auth/login', {
    username: 'ada@acme.com',
    password: PASSWORD,
  })
  const created = await post(
    '/orgs',
    { id: 'acme', name: 'Acme', domain: 'acme.com' },
    login.body.accessToken
  )
  expect(created.res.status).toBe(201)
})

it('generates the development keys, and requires them in production', () => {
  expect(loadConfig({}).warnings).toHaveLength(2)
  const { privateKey, publicKey } = generateKeys()
  expect(() =>
    loadConfig({
      NODE_ENV: 'production',
      JWT_PRIVATE_KEY: privateKey,
      JWT_PUBLIC_KEY: publicKey,
    })
  ).toThrow('AUTH_SECRET_KEY is required.')
  expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(
    'JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required.'
  )
})
