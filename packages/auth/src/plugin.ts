import {
  definePlugin,
  type DotpressRequest,
  type Middleware,
} from '@dotpress/core'
import { internalsOf, type Auth } from './auth.js'
import { registerRoutes } from './routes/index.js'
import type { ResolvedCookieOptions } from './types.js'
import './context.js'

export interface AuthPluginOptions {
  /** Prefix of the authentication routes. Defaults to `/auth`. */
  prefix?: string
  /** Registers the authentication routes. Defaults to `true`. */
  routes?: boolean
  /**
   * Publishes the public keys at `GET /.well-known/jwks.json`, for other
   * services verifying the tokens. Defaults to `false`.
   */
  jwks?: boolean
}

const PLUGIN_OPTIONS: readonly string[] = [
  'prefix',
  'routes',
  'jwks',
] satisfies (keyof AuthPluginOptions)[]

/** Security schemes of the plugin, for documentation generators. */
export const AUTH_SECURITY_SCHEMES = {
  bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
} as const

const BEARER = /^bearer +(\S+) *$/i

/**
 * Access token of a request, and where it was found. The request body is
 * never read: an app route may receive an `accessToken` field of its own
 * (a third-party token, for example), and RFC 6750 discourages it.
 */
const findAccessToken = (
  req: DotpressRequest,
  cookies: ResolvedCookieOptions
): { token: string; source: 'header' | 'cookie' } | undefined => {
  // Authentication schemes are case-insensitive (RFC 7235).
  const bearer = BEARER.exec(req.header('authorization') ?? '')
  if (bearer) return { token: bearer[1]!, source: 'header' }

  if (cookies.enabled && cookies.accessTokenInCookie) {
    const cookie = req.cookies[cookies.accessTokenName]
    if (cookie) return { token: cookie, source: 'cookie' }
  }

  return undefined
}

/** Group prefix as the router stores it: `/auth/` gives `/auth`. */
const normalizePrefix = (prefix: string) =>
  `/${prefix.split('/').filter(Boolean).join('/')}`

/**
 * Plugs an authentication service into an app:
 *
 * - reads the access token of every request, and sets `ctx.user` and
 *   `ctx.auth` when it is valid;
 * - registers the `POST /auth/login`, `POST /auth/refresh`,
 *   `GET /auth/me`, `POST /auth/restore` and `POST /auth/logout` routes.
 */
export const authPlugin = (auth: Auth, options: AuthPluginOptions = {}) => {
  const internal = internalsOf(auth)
  if (!internal) {
    throw new TypeError(
      'authPlugin(): expected an auth service created with createAuth().'
    )
  }
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('authPlugin(): options must be an object.')
  }
  for (const key of Object.keys(options)) {
    if (!PLUGIN_OPTIONS.includes(key)) {
      throw new TypeError(`authPlugin(): unknown option "${key}".`)
    }
  }
  const { settings } = internal
  const prefix = options.prefix ?? '/auth'

  return definePlugin({
    name: 'auth',
    auth,
    securitySchemes: AUTH_SECURITY_SCHEMES,
    async setup(api) {
      // Fails at startup on invalid keys. The refresh token cookie is only
      // sent to the auth routes: its path is their browser path.
      await internal.init({
        ...(options.routes === false
          ? {}
          : { routesPath: api.publicPath(normalizePrefix(prefix)) }),
        ...(api.cors ? { cors: api.cors } : {}),
      })

      api.decorateContext('user', () => undefined)
      api.decorateContext('auth', () => undefined)

      // Requests whose bearer token was rejected (expired, revoked…).
      const rejectedTokens = new WeakSet<object>()

      const authenticate: Middleware = async (ctx) => {
        const found = findAccessToken(ctx.req, settings.cookies)
        if (!found) return
        const { token } = found

        // Cross-site request forgery: the browser attached the cookie to a
        // request from another origin. The request stays anonymous.
        if (
          found.source === 'cookie' &&
          !(await auth.isCookieAuthenticationAllowed(ctx.req))
        ) {
          ctx.logger.warn(
            { origin: ctx.req.header('origin') },
            'Access token cookie ignored: cross-origin request (see cookies.trustedOrigins)'
          )
          return
        }

        try {
          const session = await auth.verifyAccessToken(token)
          const user = await settings.dataProvider.findUserById(session.userId)
          if (!user) {
            if (found.source === 'header') rejectedTokens.add(ctx)
            return
          }

          ctx.user = user
          ctx.auth = { ...session, roles: auth.getUserRoles(user) }
        } catch (error) {
          if (found.source === 'header') rejectedTokens.add(ctx)
          ctx.logger.warn(
            error instanceof Error ? error : { error },
            'Invalid access token'
          )
        }
      }

      api.addGlobalMiddleware(authenticate)

      // Challenge of the 401 responses (RFC 7235, RFC 6750), unless one was
      // set by the app or another plugin.
      api.hooks.onResponse(({ response, ctx }) => {
        if (response.status !== 401) return
        const has = Object.keys(response.headers).some(
          (name) => name.toLowerCase() === 'www-authenticate'
        )
        if (has) return
        return {
          ...response,
          headers: {
            ...response.headers,
            'www-authenticate':
              ctx && rejectedTokens.has(ctx)
                ? 'Bearer error="invalid_token"'
                : 'Bearer',
          },
        }
      })

      if (options.jwks) {
        api.defineRoute({
          path: '/.well-known/jwks.json',
          meta: { tags: ['auth'], summary: 'Public keys of the access tokens' },
          handler: async ({ res }) => {
            // Short cache: verifiers pick up a rotation within minutes.
            res.setHeader('cache-control', 'public, max-age=300')
            return auth.getJwks()
          },
        })
      }

      if (options.routes !== false) {
        registerRoutes(api.createGroup(prefix), { auth, settings })
      }
    },
  })
}
