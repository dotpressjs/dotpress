import { createHash, randomBytes } from 'node:crypto'
import { createBcryptHasher, hashPassword } from '@dotpress/auth'
import {
  createMailer,
  createMemoryProvider,
  type MemoryProvider,
} from '@dotpress/mailer'
import { createMemoryLogger, memoryAdapter } from '@dotpress/testing'
import { vi } from 'vitest'
import { createNotesApp } from '../src/app.ts'
import { generateKeys } from '../src/keys.ts'
import { createStore, type Role } from '../src/store.ts'

/**
 * A PKCE pair: the browser that signs up sends the challenge and keeps
 * the verifier, which the verification link of its address needs.
 */
export const pkcePair = () => {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** One key pair per test file: generating one takes about 100 ms. */
const keys = generateKeys()

/** Low bcrypt cost: fast tests. Production keeps the default, 12. */
export const passwordHasher = createBcryptHasher({ rounds: 4 })

export const PASSWORD = 'correct horse battery staple'

export const APP_URL = 'https://app.example.com'

/** Default cookie names, with the default secure attributes. */
export const ACCESS_COOKIE = '__Host-dotpress_access_token'
export const REFRESH_COOKIE = '__Secure-dotpress_refresh_token'

/** Login and refresh response, in body mode. */
export interface Tokens {
  userId: string
  accessToken: string
  refreshToken: string
  expiresIn: number
  expiresAt: string
}

/** A mailer keeping the emails in memory, readable by the tests. */
export const createTestMailer = () => {
  const outbox = createMemoryProvider()
  const mailer = createMailer({ provider: outbox, from: 'noreply@example.com' })
  return { outbox, mailer }
}

/** Pages of the app the links of the emails open. */
export type LinkPage =
  'verify-email' | 'reset-password' | 'confirm-email-change'

/**
 * The token of the last link to a page sent to an address, as the page
 * reads it from its query string. Some routes answer before the email is
 * sent: the email is waited for.
 */
export const linkToken = (outbox: MemoryProvider, to: string, page: LinkPage) =>
  vi.waitFor(() => {
    const prefix = `${APP_URL}/${page}?`
    const url = outbox.sent
      .filter((mail) => mail.to.some(({ address }) => address === to))
      .map((mail) =>
        mail.text.split(/\s+/).find((word) => word.startsWith(prefix))
      )
      .findLast((link) => link !== undefined)
    const token = url && new URL(url).searchParams.get('token')
    if (!token) throw new Error(`No ${page} link sent to ${to}.`)
    return token
  })

/**
 * The app on the memory adapter of `@dotpress/testing`: requests run in
 * memory, without opening a port.
 */
export const startApp = async () => {
  const adapter = memoryAdapter()
  const store = createStore()
  const { outbox, mailer } = createTestMailer()
  const app = await createNotesApp({
    adapter,
    keys,
    store,
    issuer: 'https://api.example.com',
    appUrl: APP_URL,
    mailer,
    passwordHasher,
    logger: createMemoryLogger(),
  })

  const request = (path: string, init?: RequestInit) =>
    adapter.fetch(new Request(`https://api.example.com${path}`, init))

  const post = (
    path: string,
    body: unknown = {},
    headers: Record<string, string> = {}
  ) =>
    request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  /** Creates a verified account in the store, without sign-up. */
  const createUser = async (email: string, role: Role = 'user') =>
    store.users.create({
      email,
      role,
      passwordHash: await hashPassword(PASSWORD, { hasher: passwordHasher }),
    })

  /** The `username` field of the login carries the email. */
  const login = (
    email: string,
    options: Record<string, unknown> = {},
    password = PASSWORD
  ) => post('/auth/login', { username: email, password, ...options })

  /** Logs in in body mode, and returns the token pair. */
  const loginTokens = async (email: string) =>
    (await (await login(email)).json()) as Tokens

  return {
    store,
    outbox,
    request,
    post,
    createUser,
    login,
    loginTokens,
    linkToken: (to: string, page: LinkPage) => linkToken(outbox, to, page),
    close: () => app.close(),
  }
}

export type TestApi = Awaited<ReturnType<typeof startApp>>

export const bearer = (accessToken: string) => ({
  authorization: `Bearer ${accessToken}`,
})

/** Cookies set by a response, by name. */
export const cookiesOf = (res: Response) =>
  Object.fromEntries(
    res.headers.getSetCookie().map((cookie) => {
      const [pair = ''] = cookie.split(';')
      const index = pair.indexOf('=')
      return [
        pair.slice(0, index),
        { value: pair.slice(index + 1), raw: cookie },
      ]
    })
  )

/** `Cookie` header sending the cookies a browser keeps. */
export const cookieHeader = (cookies: Record<string, { value: string }>) =>
  Object.entries(cookies)
    .map(([name, { value }]) => `${name}=${value}`)
    .join('; ')
