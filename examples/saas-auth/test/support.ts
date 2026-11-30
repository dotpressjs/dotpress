import { createHash, randomBytes } from 'node:crypto'
import { vi } from 'vitest'
import { honoAdapter } from '@dotpress/adapter-hono'
import {
  createBcryptHasher,
  hashPassword,
  type AuthMessageType,
} from '@dotpress/auth'
import type { OAuthProvider } from '@dotpress/auth/oauth'
import {
  createMessageOutbox,
  type MessageOutbox,
  type VirtualCreationOptions,
  type VirtualRequestOptions,
} from '@dotpress/auth/testing'
import { createMemoryLogger, type MemoryLogger } from '@dotpress/testing'
import { createSaasApp } from '../src/app.ts'
import { generateKeys } from '../src/config.ts'
import { openDatabase, type Database } from '../src/db/database.ts'
import {
  createTenantStore,
  type Organization,
  type OrgSso,
  type TenantStore,
} from '../src/db/tenants.ts'
import type { InvitationMessage } from '../src/routes.ts'
import { createSecretCipher } from '../src/secret-cipher.ts'

/** One key pair per test file: generating one takes about 100 ms. */
const keys = generateKeys()

/** Low bcrypt cost: fast tests. Production keeps the default, 12. */
const passwordHasher = createBcryptHasher({ rounds: 4 })

export const PASSWORD = 'correct horse battery staple'
export const API_URL = 'https://api.example.com'
export const APP_URL = 'https://app.example.com'
export const RP_ID = 'app.example.com'

const SECRET_KEY = {
  id: 'test',
  key: Buffer.alloc(32, 7).toString('base64'),
}

/**
 * The fields the tests read in the JSON answers of the API. Each answer
 * has some of them: the others are undefined.
 */
export interface Answer {
  status: string
  error: string
  data: Record<string, unknown>
  userId: string
  accessToken: string
  refreshToken: string
  challengeToken: string
  factors: { id: string; type: string; primary: boolean }[]
  factorId: string
  secret: string
  recoveryCodes: string[]
  trustedDeviceToken: string
  options: VirtualCreationOptions & VirtualRequestOptions
  connectionId: string | null
  enforced: boolean
  domainVerification: { type: string; name: string; value: string } | null
  [field: string]: unknown
}

export interface TestAppOptions {
  oauthProviders?: readonly OAuthProvider[]
  /** The fetch of the SSO requests to the OpenID Connect IdPs. */
  ssoFetch?: typeof fetch
  /** The DNS TXT records, by host name. Defaults to none. */
  txtRecords?: Record<string, string[][]>
}

export interface ApiCall {
  res: Response
  body: Answer
}

/** The app under test, with its database and helpers. */
export interface TestApi {
  db: Database
  tenants: TenantStore
  outbox: MessageOutbox
  /** The log of the app. */
  logger: MemoryLogger
  /** The invitations sent, oldest first. */
  invitations: InvitationMessage[]
  request(path: string, init?: RequestInit): Promise<Response>
  /** A JSON request, with the access token when given. */
  call(
    method: string,
    path: string,
    body?: unknown,
    accessToken?: string
  ): Promise<ApiCall>
  post(path: string, body?: unknown, accessToken?: string): Promise<ApiCall>
  get(path: string, accessToken?: string): Promise<ApiCall>
  /** A verified account with a password (unless `password: false`), created without sign-up. */
  createUser(
    email: string,
    input?: { role?: 'user' | 'admin'; password?: boolean }
  ): Promise<string>
  /** A password login in body mode; `extra` adds fields to the body. */
  login(email: string, extra?: Record<string, unknown>): Promise<ApiCall>
  /** The access token of a password login without second factor. */
  accessTokenOf(email: string): Promise<string>
  /**
   * An organization owned by `ownerId`, with its SSO connection when given.
   * Its domain is verified, unless `domainVerified: false`.
   */
  createOrganization(
    input: {
      id: string
      domain?: string
      ownerId: string
      domainVerified?: boolean
    },
    sso?: OrgSso
  ): Promise<Organization>
  close(): Promise<void>
}

/**
 * The last message of a type sent to an address. Some routes answer
 * before sending: the message is waited for.
 */
export const messageTo = <Type extends AuthMessageType>(
  outbox: MessageOutbox,
  type: Type,
  to: string
) =>
  vi.waitFor(() => {
    const message = outbox.last(type, to)
    if (!message) throw new Error(`No ${type} message sent to ${to}.`)
    return message
  })

/** A PKCE pair: a verifier kept by the client, its S256 challenge sent. */
export const pkcePair = () => {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** The cookies a response sets, as a `Cookie` header (cleared ones left out). */
export const cookieHeader = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0] ?? '')
    .filter((pair) => !pair.endsWith('='))
    .join('; ')

/**
 * The app on the Hono adapter, in memory, over a fresh SQLite database:
 * requests run without opening a port.
 */
export const startApp = async (
  options: TestAppOptions = {}
): Promise<TestApi> => {
  const db = openDatabase(':memory:')
  const tenants = createTenantStore(db, createSecretCipher([SECRET_KEY]))
  const invitations: InvitationMessage[] = []
  const outbox = createMessageOutbox()
  const logger = createMemoryLogger()
  const adapter = honoAdapter()
  const app = await createSaasApp({
    adapter,
    db,
    keys,
    secretKey: SECRET_KEY,
    apiUrl: API_URL,
    appUrl: APP_URL,
    rpId: RP_ID,
    messages: { send: outbox.send },
    sendInvitation: async (message) => {
      invitations.push(message)
    },
    resolveTxt: async (hostname) => {
      const records = options.txtRecords?.[hostname]
      if (!records) {
        throw Object.assign(new Error(`queryTxt ENOTFOUND ${hostname}`), {
          code: 'ENOTFOUND',
        })
      }
      return records
    },
    oauthProviders: options.oauthProviders ?? [],
    ...(options.ssoFetch && { ssoFetch: options.ssoFetch }),
    passwordHasher,
    logger,
  })

  const request = (path: string, init?: RequestInit) =>
    adapter.fetch(new Request(`${API_URL}${path}`, init))

  const call: TestApi['call'] = async (method, path, body, accessToken) => {
    const res = await request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(accessToken && { authorization: `Bearer ${accessToken}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { res, body: (text ? JSON.parse(text) : {}) as Answer }
  }

  const post: TestApi['post'] = (path, body = {}, accessToken) =>
    call('POST', path, body, accessToken)

  const get: TestApi['get'] = (path, accessToken) =>
    call('GET', path, undefined, accessToken)

  const createUser: TestApi['createUser'] = async (email, input = {}) =>
    (
      await tenants.createUser({
        email,
        passwordHash:
          input.password === false
            ? null
            : await hashPassword(PASSWORD, { hasher: passwordHasher }),
        emailVerified: true,
        ...(input.role && { role: input.role }),
      })
    ).id

  const login: TestApi['login'] = (email, extra = {}) =>
    post('/auth/login', { username: email, password: PASSWORD, ...extra })

  const accessTokenOf: TestApi['accessTokenOf'] = async (email) => {
    const { body } = await login(email)
    if (!body.accessToken) throw new Error(`No access token: ${body.status}.`)
    return body.accessToken
  }

  const createOrganization: TestApi['createOrganization'] = async (
    input,
    sso
  ) => {
    const org = await tenants.createOrganization({
      id: input.id,
      name: input.id,
      domain: input.domain ?? null,
      domainChallenge: input.domain
        ? 'dotpress-domain-verification=test'
        : null,
      ownerId: input.ownerId,
    })
    if (org === 'taken') throw new Error(`${input.id} is taken.`)
    if (input.domain && input.domainVerified !== false) {
      await tenants.markDomainVerified(org.id)
    }
    if (sso) await tenants.configureSso(org.id, sso)
    return (await tenants.findOrganization(org.id)) ?? org
  }

  return {
    db,
    tenants,
    outbox,
    logger,
    invitations,
    request,
    call,
    post,
    get,
    createUser,
    login,
    accessTokenOf,
    createOrganization,
    close: async () => {
      await app.close()
      db.close()
    },
  }
}
