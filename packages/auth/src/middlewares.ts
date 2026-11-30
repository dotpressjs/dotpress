import {
  defineMiddleware,
  forbiddenError,
  unauthorizedError,
  type Duration,
} from '@dotpress/core'
import { authRouteError } from './core/errors.js'
import { wholeSeconds } from './options/assert.js'
import type { AuthMethod, AuthSession, AuthUser } from './types.js'

/** Documents the routes using the guards as secured by an access token. */
const SECURED = { security: ['bearerAuth'] }

/** Context guaranteed by `requireAuth`, `requireRole()` and `requireClient()`. */
export interface AuthenticatedContext {
  user: AuthUser
  auth: AuthSession
}

/**
 * Requires an authenticated user (`401 UNAUTHORIZED` otherwise). In the
 * handlers of the routes using it, `ctx.user` and `ctx.auth` are defined.
 */
export const requireAuth = defineMiddleware<AuthenticatedContext>(
  (ctx) => (ctx.user && ctx.auth ? undefined : unauthorizedError()),
  SECURED
)

/**
 * Requires an authenticated user with at least one of the roles
 * (`401 UNAUTHORIZED` without user, `403 FORBIDDEN` without role). Roles
 * come from the `getUserRoles` setting of `createAuth()`.
 */
export const requireRole = (...roles: [string, ...string[]]) => {
  if (roles.length === 0) {
    throw new TypeError('requireRole(): expected at least one role.')
  }

  return defineMiddleware<AuthenticatedContext>((ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    const granted = ctx.auth.roles
    return roles.some((role) => granted.includes(role))
      ? undefined
      : forbiddenError()
  }, SECURED)
}

/**
 * Requires an access token issued for one of the clients (`401
 * UNAUTHORIZED` without user, `403 FORBIDDEN` for another client). For
 * example, keeps the tokens of a mobile app away from the backoffice
 * routes. It does not prove which application sends the request: combine
 * it with `requireRole()`.
 */
export const requireClient = (...clientIds: [string, ...string[]]) => {
  if (clientIds.length === 0) {
    throw new TypeError('requireClient(): expected at least one client.')
  }

  return defineMiddleware<AuthenticatedContext>((ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    const { clientId } = ctx.auth
    return clientId !== undefined && clientIds.includes(clientId)
      ? undefined
      : forbiddenError()
  }, SECURED)
}

const seconds = (fn: string, maxAge: unknown) =>
  wholeSeconds('maxAge', maxAge, 1, fn)

/** Time of the last authentication of a session, in milliseconds. */
export const lastAuthentication = (auth: AuthSession) =>
  Math.max(
    auth.authTime.getTime(),
    auth.session?.reauthenticatedAt?.getTime() ?? 0
  )

/** Time of the last second factor of a session, if any. */
export const lastMfaVerification = (auth: AuthSession) =>
  auth.session?.mfaVerifiedAt?.getTime() ??
  (auth.amr.includes('mfa') ? auth.authTime.getTime() : undefined)

/**
 * Requires a session authenticated within `maxAge`: at login, or by a
 * recent authentication (`auth.sessions.markReauthenticated()`). Otherwise
 * `403 REAUTHENTICATION_REQUIRED`, with `data: { maxAgeSeconds, methods }`.
 * For sensitive actions: deleting the account, changing the email. An
 * impersonation session gets `403 IMPERSONATION_FORBIDDEN`: its
 * authentication is the one of the support agent, not of the user.
 */
export const requireRecentAuth = ({ maxAge }: { maxAge: Duration }) => {
  const maxAgeSeconds = seconds('requireRecentAuth()', maxAge)
  return defineMiddleware<AuthenticatedContext>((ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    if (ctx.auth.actor) return authRouteError('IMPERSONATION_FORBIDDEN')
    return Date.now() - lastAuthentication(ctx.auth) <= maxAgeSeconds * 1000
      ? undefined
      : authRouteError('REAUTHENTICATION_REQUIRED', {
          maxAgeSeconds,
          methods: ['password'],
        })
  }, SECURED)
}

/**
 * Requires a session that satisfied multi-factor authentication: at login
 * (`mfa` in `amr`), or later (`mfaVerifiedAt` of the session record), and
 * within `maxAge` when given. Otherwise `403 MFA_REQUIRED`.
 */
export const requireMfa = (options: { maxAge?: Duration } = {}) => {
  const maxAgeSeconds =
    options.maxAge === undefined
      ? undefined
      : seconds('requireMfa()', options.maxAge)
  return defineMiddleware<AuthenticatedContext>((ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    const verifiedAt = lastMfaVerification(ctx.auth)
    const satisfied =
      verifiedAt !== undefined &&
      (maxAgeSeconds === undefined ||
        Date.now() - verifiedAt <= maxAgeSeconds * 1000)
    return satisfied
      ? undefined
      : authRouteError(
          'MFA_REQUIRED',
          maxAgeSeconds === undefined ? {} : { maxAgeSeconds }
        )
  }, SECURED)
}

/**
 * Requires a session started by one of the methods (`403 FORBIDDEN`
 * otherwise): for example, keeps the sessions of `generateTokensForUser()`
 * (`token`) or of impersonation out of a route.
 */
export const requireAuthMethod = (
  ...methods: [AuthMethod, ...AuthMethod[]]
) => {
  if (methods.length === 0) {
    throw new TypeError('requireAuthMethod(): expected at least one method.')
  }
  return defineMiddleware<AuthenticatedContext>((ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    return methods.includes(ctx.auth.method) ? undefined : forbiddenError()
  }, SECURED)
}

/**
 * Rejects impersonation sessions (`403 IMPERSONATION_FORBIDDEN`): the
 * actions a support agent must not do for a user (payments, credentials).
 */
export const forbidImpersonation = defineMiddleware<AuthenticatedContext>(
  (ctx) => {
    if (!ctx.user || !ctx.auth) return unauthorizedError()
    return ctx.auth.actor
      ? authRouteError('IMPERSONATION_FORBIDDEN')
      : undefined
  },
  SECURED
)
