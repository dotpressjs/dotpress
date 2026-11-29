import type { RouteGroup } from '@dotpress/core'
import { authRouteError } from '../core/errors.js'
import { sha256 } from '../core/secrets.js'
import type {
  LoginFailedEvent,
  ResolvedLoginThrottleOptions,
} from '../types.js'
import {
  ROUTE_META,
  bodyTokens,
  clientIp,
  issuedExpiration,
  type RouteContext,
} from './shared.js'

/**
 * Counters of the login throttle for an attempt. The username is
 * normalized (letter case, spaces), and the keys are hashed: bounded size,
 * and no personal data in the store.
 */
const loginThrottleKeys = async (
  throttle: ResolvedLoginThrottleOptions,
  username: string,
  ipAddress: string
) => {
  const normalized = username.trim().toLowerCase()
  const { usernameAndIp, username: perUsername } = throttle.limits
  return {
    usernameAndIp: usernameAndIp && {
      key: `dotpress:login:username-ip:${await sha256(`${normalized}\n${ipAddress}`)}`,
      limit: usernameAndIp,
    },
    username: perUsername && {
      key: `dotpress:login:username:${await sha256(normalized)}`,
      limit: perUsername,
    },
  }
}

/** `POST /login`: password login. */
export const registerLoginRoute = (
  group: RouteGroup,
  { auth, settings }: RouteContext
) => {
  const { dataProvider, cookies, clients } = settings

  const loginFailed = async (event: LoginFailedEvent) => {
    await settings.onLoginFailed?.(event)
    return authRouteError('INVALID_LOGIN')
  }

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

      // Brute force protection, before any password check: the attempt
      // is counted first (atomic increment), so that parallel attempts
      // cannot pass before the counter is updated.
      const throttle = settings.loginThrottle
      const counters =
        throttle &&
        (await loginThrottleKeys(throttle, username, event.ipAddress))
      if (throttle && counters) {
        let retryAfter = 0
        for (const counter of [counters.usernameAndIp, counters.username]) {
          if (!counter) continue
          const state = await throttle.store.increment(
            counter.key,
            counter.limit.window
          )
          if (state.count > counter.limit.max) {
            retryAfter = Math.max(
              retryAfter,
              Math.ceil((state.resetAt.getTime() - Date.now()) / 1000),
              1
            )
          }
        }
        if (retryAfter > 0) {
          await settings.onLoginFailed?.({
            ...event,
            errorType: 'too_many_attempts',
          })
          res.setHeader('retry-after', String(retryAfter))
          return authRouteError('TOO_MANY_LOGIN_ATTEMPTS')
        }
      }

      const rejected = await settings.beforeLogin?.({ ...event, req })
      if (rejected) return rejected

      const user = await dataProvider.findUserIdentifiers(username)
      // The password is checked even for unknown users, against a dummy
      // hash: both failures take the same time.
      const passwordValid = await auth.verifyPassword(
        password,
        user?.passwordHash
      )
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

      // A successful login clears the counter of this client only: a
      // distributed attack on the account keeps being counted.
      if (throttle && counters?.usernameAndIp) {
        await throttle.store.reset(counters.usernameAndIp.key)
      }

      await settings.onLoginSuccess?.({ ...event, userId: user.userId })

      // Upgrades a hash with another cost (passwordHashRounds raised).
      if (
        dataProvider.updatePasswordHash &&
        user.passwordHash &&
        auth.passwordNeedsRehash(user.passwordHash)
      ) {
        try {
          await dataProvider.updatePasswordHash(
            user.userId,
            await auth.rehashPassword(password)
          )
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
