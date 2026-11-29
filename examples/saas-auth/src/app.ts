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
import { adminRouter, orgsRouter } from './routes.ts'

export interface SaasAppOptions<TAdapter extends HttpAdapter> {
  adapter: TAdapter
  db: Database
  keys: KeyPairOptions
  secretKey: SecretKey
  apiUrl: string
  appUrl: string
  rpId: string
  messages: MessagesOptions
  oauthProviders: readonly OAuthProvider[]
  ssoFetch?: typeof fetch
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
  ...options
}: SaasAppOptions<TAdapter>) => {
  const tenants = createTenantStore(db)
  const auth = createAuthService({
    ...options,
    dataProvider: createSqlDataProvider(db),
    tenants,
    rateLimitStore: createSqlRateLimitStore(db),
    ...(logger && { logger }),
  })

  return createApp({
    adapter,
    ...(logger && { logger }),
    routers: [orgsRouter(tenants), adminRouter(auth, tenants)],
    // Reads the access token of every request (ctx.user, ctx.auth), and
    // serves the /auth routes of every enabled feature.
    plugins: [authPlugin(auth)],
  })
}
