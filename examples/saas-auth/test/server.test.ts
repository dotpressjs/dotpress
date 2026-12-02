import { honoAdapter } from '@dotpress/adapter-hono/node'
import { createAuthMessages } from '@dotpress/auth/messages'
import { createMailer, createMemoryProvider } from '@dotpress/mailer'
import { createMemoryLogger } from '@dotpress/testing'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createSaasApp } from '../src/app.ts'
import { nodeClientIp } from '../src/client-ip.ts'
import { generateKeys, loadConfig } from '../src/config.ts'
import { openDatabase } from '../src/db/database.ts'
import { PASSWORD, pkcePair } from './support.ts'

// The app served by Node.js (@hono/node-server), reached over HTTP, with
// the settings of development and the emails of server.ts, kept in memory.
const outbox = createMemoryProvider()
const mailer = createMailer({ provider: outbox, from: 'noreply@example.com' })
let baseUrl: string
let close: () => Promise<void>

beforeAll(async () => {
  const db = openDatabase(':memory:')
  const config = loadConfig({
    PORT: '0',
    NODE_ENV: 'development',
    TRUSTED_PROXIES: '127.0.0.1,::1',
  })
  const app = await createSaasApp({
    // As in server.ts: the test client plays a proxy on the same host.
    adapter: honoAdapter({ getIp: nodeClientIp(config.trustedProxies) }),
    db,
    keys: config.keys,
    secretKey: config.secretKey,
    apiUrl: config.apiUrl,
    appUrl: config.appUrl,
    rpId: config.rpId,
    messages: createAuthMessages({ mailer }),
    sendInvitation: async () => {},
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

const post = async (
  path: string,
  body: unknown,
  accessToken?: string,
  headers: Record<string, string> = {}
) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
      ...headers,
    },
    body: JSON.stringify(body),
  })
  return { res, body: (await res.json()) as Record<string, string> }
}

it('signs up, logs in and creates an organization over HTTP', async () => {
  const { verifier, challenge } = pkcePair()
  await post('/auth/sign-up', {
    email: 'ada@acme.com',
    password: PASSWORD,
    codeChallenge: challenge,
  })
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
  expect(
    (await post('/auth/email/verify', { token, codeVerifier: verifier })).res
      .status
  ).toBe(200)

  // The proxy gives the address of the client: the session records it.
  const login = await post(
    '/auth/login',
    { username: 'ada@acme.com', password: PASSWORD },
    undefined,
    { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' }
  )
  const sessions = await fetch(`${baseUrl}/auth/sessions`, {
    headers: { authorization: `Bearer ${login.body.accessToken}` },
  })
  expect(await sessions.json()).toMatchObject([{ ipAddress: '203.0.113.7' }])

  const created = await post(
    '/orgs',
    { id: 'acme', name: 'Acme', domain: 'acme.com' },
    login.body.accessToken
  )
  expect(created.res.status).toBe(201)
})

it('requires the keys and https URLs, unless in development', () => {
  expect(loadConfig({ NODE_ENV: 'development' }).warnings).toHaveLength(2)
  const { privateKey, publicKey } = generateKeys()
  const production = {
    API_URL: 'https://api.example.com',
    APP_URL: 'https://app.example.com',
    JWT_PRIVATE_KEY: privateKey,
    JWT_PUBLIC_KEY: publicKey,
    AUTH_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
  }
  expect(loadConfig(production).warnings).toEqual([])
  // Without NODE_ENV, as with `npm start`: no development default.
  expect(() => loadConfig({ ...production, AUTH_SECRET_KEY: '' })).toThrow(
    'AUTH_SECRET_KEY is required.'
  )
  expect(() =>
    loadConfig({ ...production, NODE_ENV: 'production', JWT_PUBLIC_KEY: '' })
  ).toThrow('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required.')
  expect(() => loadConfig({ ...production, API_URL: undefined })).toThrow(
    'API_URL is required.'
  )
  expect(() =>
    loadConfig({ ...production, APP_URL: 'http://app.example.com' })
  ).toThrow('APP_URL must be an https URL.')
})
