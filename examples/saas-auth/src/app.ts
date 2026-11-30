import { resolveTxt as resolveTxtWithDns } from 'node:dns/promises'
import type { OAuthProvider } from '@dotpress/auth/oauth'
import {
  authPlugin,
  type KeyPairOptions,
  type MessagesOptions,
  type PasswordHasher,
  type SecretKey,
} from '@dotpress/auth'
import { createApp, type HttpAdapter, type Logger } from '@dotpress/core'
import { createAuthService } from './auth.ts'
import type { Database } from './db/database.ts'
import { createSqlDataProvider } from './db/provider.ts'
import { createSqlRateLimitStore } from './db/rate-limits.ts'
import { createTenantStore } from './db/tenants.ts'
import {
  adminRouter,
  orgsRouter,
  type InvitationMessage,
  type ResolveTxt,
} from './routes.ts'
import { createSecretCipher } from './secret-cipher.ts'

export interface SaasAppOptions<TAdapter extends HttpAdapter> {
  adapter: TAdapter
  db: Database
  keys: KeyPairOptions
  secretKey: SecretKey
  apiUrl: string
  appUrl: string
  rpId: string
  messages: MessagesOptions
  /** Sends the invitations to the organizations. */
  sendInvitation: (message: InvitationMessage) => Promise<void>
  oauthProviders: readonly OAuthProvider[]
  /** The fetch of the SSO requests. Defaults to `createSafeFetch()`. */
  ssoFetch?: typeof fetch
  /** Reads the TXT records proving the domains. Defaults to `node:dns/promises`. */
  resolveTxt?: ResolveTxt
  passwordHasher?: PasswordHasher
  logger?: Logger
}

/**
 * Creates the app on a Hono adapter: `@dotpress/adapter-hono/node` in
 * `server.ts`, `@dotpress/adapter-hono` (in memory) in the tests.
 */
export const createSaasApp = <TAdapter extends HttpAdapter>({
  adapter,
  db,
  logger,
  sendInvitation,
  resolveTxt = resolveTxtWithDns,
  ...options
}: SaasAppOptions<TAdapter>) => {
  const tenants = createTenantStore(
    db,
    createSecretCipher([options.secretKey]),
    logger
  )
  const rateLimitStore = createSqlRateLimitStore(db)
  const auth = createAuthService({
    ...options,
    dataProvider: createSqlDataProvider(db),
    tenants,
    rateLimitStore,
    ...(logger && { logger }),
  })

  return createApp({
    adapter,
    ...(logger && { logger }),
    // The front-end, on its own origin, calls the API with the cookies.
    cors: { origin: [new URL(options.appUrl).origin], credentials: true },
    routers: [
      orgsRouter({
        tenants,
        sessions: auth.sessions,
        rateLimits: rateLimitStore,
        resolveTxt,
        sendInvitation,
        apiUrl: options.apiUrl,
        appUrl: options.appUrl,
      }),
      adminRouter(auth, tenants),
    ],
    // Reads the access token of every request (ctx.user, ctx.auth), and
    // serves the /auth routes of every enabled feature.
    plugins: [authPlugin(auth)],
  })
}
