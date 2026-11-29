import type { RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import {
  countAttempt,
  countFailure,
  countersOf,
  resetCounters,
} from '../core/rate-limits.js'
import type { LoginFailedEvent, ResolvedRateLimits } from '../types.js'
import {
  ROUTE_META,
  bodyTokens,
  clientIp,
  issuedExpiration,
  type RouteContext,
} from './shared.js'

/**
 * Counters of the login limits for an attempt, the username normalized
 * (letter case, spaces). The `usernameAndIp` ones are reset by a success.
 */
const loginCounters = async (
  limits: ResolvedRateLimits['login'],
  username: string,
  ipAddress: string
) => {
  const normalized = username.trim().toLowerCase()
  const [usernameAndIp, perUsername, perIp] = await Promise.all([
    countersOf(
      'login:username-ip',
      limits.usernameAndIp,
      `${normalized}\n${ipAddress}`
    ),
    countersOf('login:username', limits.username, normalized),
    // Without address (local requests), there is no client to count.
    countersOf('login:ip', ipAddress ? limits.ip : [], ipAddress),
  ])
  return { usernameAndIp, all: [...usernameAndIp, ...perUsername, ...perIp] }
}

/** `POST /login`: password login. */
export const registerLoginRoute = (
  group: RouteGroup,
  { auth, settings, passwords }: RouteContext
) => {
  const { dataProvider, cookies, clients } = settings

  const rateLimits = settings.rateLimits
  const noCounters = { usernameAndIp: [], all: [] }

  group.defineRoute({
    method: 'post',
    path: '/login',
    meta: {
      ...ROUTE_META,
      summary: 'Log in with a username and a password',
      responses: {
        401: 'Invalid credentials (`INVALID_LOGIN`).',
        429: 'Too many failed attempts (`TOO_MANY_LOGIN_ATTEMPTS`), with a `Retry-After` header.',
      },
    },
    schema: (z) => ({
      body: z.object({
        username: z.string(),
        password: z.string(),
        // One of the allowed clients when the clients setting is defined,
        // otherwise any string, only reported in the login events.
        clientId: !clients
          ? z.string().optional()
          : clients.required
            ? z.enum(clients.allowed as [string, ...string[]])
            : z.enum(clients.allowed as [string, ...string[]]).optional(),
        mode: z.enum(['body', 'cookie']).optional(),
      }),
      response: z.object({
        userId: z.string(),
        accessToken: z.string().optional(),
        refreshToken: z.string().optional(),
        expiresIn: z.number(),
        expiresAt: z.string(),
        sessionExpiresAt: z.string().optional(),
      }),
    }),
    handler: async ({ req, res, logger }) => {
      const { username, password, clientId, mode } = req.body
      const event = {
        username,
        clientId: clientId ?? '',
        ipAddress: clientIp(req),
      }

      // Brute force protection, before any password check. The attempts
      // are counted first (atomic increment), so that parallel attempts
      // cannot pass before the counters are updated.
      const counters = rateLimits
        ? await loginCounters(rateLimits.login, username, event.ipAddress)
        : noCounters
      const retryAfter = rateLimits
        ? await countAttempt(rateLimits.store, counters.all)
        : 0
      if (retryAfter > 0) {
        await settings.onLoginFailed?.({
          ...event,
          errorType: 'too_many_attempts',
        })
        res.setHeader('retry-after', String(retryAfter))
        return authRouteError('TOO_MANY_LOGIN_ATTEMPTS')
      }

      const loginFailed = async (failure: LoginFailedEvent) => {
        if (rateLimits) await countFailure(rateLimits.store, counters.all)
        await settings.onLoginFailed?.(failure)
        return authRouteError('INVALID_LOGIN')
      }

      const rejected = await settings.beforeLogin?.({ ...event, req })
      if (rejected) return rejected

      const user = await dataProvider.findUserIdentifiers(username)
      // The password is checked even for unknown users, against a dummy
      // hash: both failures take the same time.
      const passwordValid = await passwords.verify(password, user?.passwordHash)
      if (!user) {
        return loginFailed({ ...event, errorType: 'invalid_username' })
      }

      if (!passwordValid) {
        return loginFailed({ ...event, errorType: 'invalid_password' })
      }

      if (
        clientId !== undefined &&
        clients?.isUserRoleAllowed &&
        !clients.isUserRoleAllowed({
          userId: user.userId,
          role: user.role,
          clientId,
        })
      ) {
        return loginFailed({ ...event, errorType: 'invalid_role' })
      }

      const tokens = await auth.generateTokensForUser({
        userId: user.userId,
        username,
        // Without clients setting, the clientId is only reported in the
        // login events: an unchecked value is not written in the token.
        clientId: clients ? clientId : undefined,
      })

      // A successful login clears the counters of this client only: a
      // distributed attack on the account keeps being counted.
      if (rateLimits) {
        await resetCounters(rateLimits.store, counters.usernameAndIp)
      }

      await settings.onLoginSuccess?.({ ...event, userId: user.userId })

      // Upgrades a hash of a legacy hasher, or with other parameters.
      if (dataProvider.updatePasswordHash && user.passwordHash) {
        try {
          const upgrade = await passwords.rehash(password, user.passwordHash)
          if (upgrade) {
            await dataProvider.updatePasswordHash(user.userId, upgrade.hash)
          }
        } catch (error) {
          logger.warn(
            error instanceof Error ? error : { error },
            'Cannot update the password hash'
          )
        }
      }

      const inCookies = mode === 'cookie' && cookies.enabled
      if (inCookies) auth.setAuthCookies(res, tokens)

      return {
        userId: user.userId,
        ...bodyTokens(cookies, tokens, inCookies),
        ...issuedExpiration(tokens),
      }
    },
  })
}
