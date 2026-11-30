import { expressAdapter } from '@dotpress/adapter-express'
import { createMemoryLogger } from '@dotpress/testing'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createNotesApp } from '../src/app.ts'
import { generateKeys } from '../src/keys.ts'
import { createStore } from '../src/store.ts'
import {
  APP_URL,
  bearer,
  cookieHeader,
  cookiesOf,
  createTestMailer,
  linkToken,
  PASSWORD,
  passwordHasher,
  pkcePair,
  type Tokens,
} from './support.ts'

// The same app on a real Express server, reached over HTTP.
const { outbox, mailer } = createTestMailer()
let baseUrl: string
let close: () => Promise<void>

beforeAll(async () => {
  const adapter = expressAdapter()
  const app = await createNotesApp({
    adapter,
    keys: generateKeys(),
    store: createStore(),
    issuer: 'https://api.example.com',
    appUrl: APP_URL,
    mailer,
    passwordHasher,
    logger: createMemoryLogger(),
  })
  const { port } = await app.listen(0, '127.0.0.1')
  baseUrl = `http://127.0.0.1:${port}`
  close = () => app.close()
})

afterAll(() => close())

const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

/** Signs up, and verifies the email with the link received. */
const signUp = async (email: string) => {
  const { verifier, challenge } = pkcePair()
  const res = await post('/auth/sign-up', {
    email,
    password: PASSWORD,
    codeChallenge: challenge,
  })
  expect(res.status).toBe(202)
  const token = await linkToken(outbox, email, 'verify-email')
  const verified = await post('/auth/email/verify', {
    token,
    codeVerifier: verifier,
  })
  expect(verified.status).toBe(200)
}

it('signs up, and logs in with the tokens in the body', async () => {
  await signUp('alice@example.com')

  const login = await post('/auth/login', {
    username: 'alice@example.com',
    password: PASSWORD,
  })
  const { accessToken } = (await login.json()) as Tokens

  const me = await fetch(`${baseUrl}/auth/me`, { headers: bearer(accessToken) })
  expect(await me.json()).toMatchObject({ email: 'alice@example.com' })
})

it('logs in with cookies', async () => {
  await signUp('bob@example.com')

  const login = await post('/auth/login', {
    username: 'bob@example.com',
    password: PASSWORD,
    mode: 'cookie',
  })
  const cookies = cookiesOf(login)
  const headers = {
    cookie: cookieHeader(cookies),
    'sec-fetch-site': 'same-origin',
  }

  const created = await post('/notes', { text: 'Hello' }, headers)
  expect(created.status).toBe(201)

  const refreshed = await post('/auth/refresh', {}, headers)
  expect(refreshed.status).toBe(200)
})

it('serves the documentation', async () => {
  expect((await fetch(`${baseUrl}/openapi.json`)).status).toBe(200)
  expect((await fetch(`${baseUrl}/docs`)).status).toBe(200)
})
