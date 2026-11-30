import type { RouteGroup } from '@dotpress/core'
import { authRouteError, routeErrorOf } from '../core/errors.js'
import type { LoginFailureReason } from '../core/events.js'
import {
  countAttempt,
  countFailure,
  countersOf,
  resetCounters,
} from '../core/rate-limits.js'
import { sha256 } from '../core/secrets.js'
import type { LoginFailedEvent, ResolvedRateLimits } from '../types.js'
import type * as zod from 'zod'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  bodyTokens,
  clientIp,
  issuedExpiration,
  loginResponse,
  mfaRequired,
  rateLimitIp,
  refuseCrossOriginCookieMode,
  requestMeta,
  trustedDeviceTokenOf,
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
    countersOf('login:ip', limits.ip, ipAddress),
  ])
  // The IP first: a client over its limit creates no counter of a username.
  return { usernameAndIp, all: [...perIp, ...usernameAndIp, ...perUsername] }
}

/** `POST /login`: password login. */
export const registerLoginRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const { dataProvider, cookies, clients } = settings
  const { passwords, run, flow } = internal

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
        403: `Valid credentials, suspended or disabled account (\`ACCOUNT_SUSPENDED\`, \`ACCOUNT_DISABLED\`), rejected by \`beforeSession\` (\`SESSION_REJECTED\`, \`data.reason\`), or no second factor while \`mfa.required\` asks one (\`MFA_ENROLLMENT_REQUIRED\`). ${CROSS_ORIGIN_RESPONSE}`,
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
        /** Skips the second factor while valid (`mfa.trustedDevices`). */
        trustedDeviceToken: z.string().optional(),
      }),
      response: loginResponse(z as typeof zod),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const { username, password, clientId, mode } = req.body
      const crossOrigin = await refuseCrossOriginCookieMode(auth, req, mode)
      if (crossOrigin) return crossOrigin
      const event = {
        username,
        clientId: clientId ?? '',
        ipAddress: clientIp(req),
      }
      const context = {
        meta: requestMeta(req, requestId, clientId),
        logger,
        trustedDeviceToken: trustedDeviceTokenOf(
          req,
          cookies,
          req.body.trustedDeviceToken
        ),
      }
      const identifierHash = await sha256(username.trim().toLowerCase())
      const recordLocked = () =>
        run(context, (_provider, record) =>
          record({ type: 'login.locked', identifierHash })
        )

      // Brute force protection, before any password check. The attempts
      // are counted first (atomic increment), so that parallel attempts
      // cannot pass before the counters are updated.
      const counters = rateLimits
        ? await loginCounters(rateLimits.login, username, rateLimitIp(req))
        : noCounters
      const { retryAfter, crossed } = rateLimits
        ? await countAttempt(rateLimits.store, counters.all)
        : { retryAfter: 0, crossed: false }
      if (crossed) await recordLocked()
      if (retryAfter > 0) {
        await run(context, (_provider, record) =>
          record({
            type: 'login.failed',
            method: 'password',
            reason: 'locked',
            identifierHash,
          })
        )
        await settings.onLoginFailed?.({
          ...event,
          errorType: 'too_many_attempts',
        })
        res.setHeader('retry-after', String(retryAfter))
        return authRouteError('TOO_MANY_LOGIN_ATTEMPTS', {
          retryAfterSeconds: retryAfter,
        })
      }

      const loginFailed = async (
        failure: LoginFailedEvent,
        reason: LoginFailureReason,
        userId?: string
      ) => {
        await run(context, (_provider, record) =>
          record({
            type: 'login.failed',
            ...(userId && { userId }),
            method: 'password',
            reason,
            identifierHash,
          })
        )
        if (
          rateLimits &&
          (await countFailure(rateLimits.store, counters.all))
        ) {
          await recordLocked()
        }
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
        return loginFailed(
          { ...event, errorType: 'invalid_username' },
          'unknown_user'
        )
      }

      if (!passwordValid) {
        return loginFailed(
          { ...event, errorType: 'invalid_password' },
          'invalid_password',
          user.userId
        )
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
        return loginFailed(
          { ...event, errorType: 'invalid_role' },
          'invalid_role',
          user.userId
        )
      }

      const outcome = await flow.complete(
        {
          userId: user.userId,
          username,
          // Without clients setting, the clientId is only reported in the
          // login events: an unchecked value is not written in the token.
          clientId: clients ? clientId : undefined,
          method: 'password',
          amr: ['pwd'],
          status: user.status,
        },
        context,
        (_provider, record, issued) =>
          record({
            type: 'login.succeeded',
            userId: user.userId,
            sessionId: issued.sessionId,
            method: 'password',
            clientId,
          })
      )
      if (outcome.status === 'rejected') {
        const { reason } = outcome
        if (reason) {
          await run(context, (_provider, record) =>
            record({
              type: 'login.failed',
              userId: user.userId,
              method: 'password',
              reason,
              identifierHash,
            })
          )
          await settings.onLoginFailed?.({ ...event, errorType: reason })
        }
        return routeErrorOf(outcome.error)
      }
      if (outcome.status === 'mfa_required') {
        return mfaRequired(outcome.challenge)
      }
      const { tokens } = outcome

      // A successful login clears the counters of this client only: a
      // distributed attack on the account keeps being counted.
      if (rateLimits) {
        await resetCounters(rateLimits.store, counters.usernameAndIp)
      }

      await settings.onLoginSuccess?.({ ...event, userId: user.userId })

      // Upgrades a hash of a legacy hasher, or with other parameters, only
      // while the stored hash is the one checked (compare-and-set): a reset
      // or a change made meanwhile is kept.
      const previousHash = user.passwordHash
      const users = dataProvider.users
      if (
        previousHash &&
        (dataProvider.updatePasswordHash ||
          (users?.setPasswordHash && users.findAccount))
      ) {
        try {
          const upgrade = await passwords.rehash(password, previousHash)
          if (upgrade) {
            await run(context, async (provider, record) => {
              if (provider.updatePasswordHash) {
                await provider.updatePasswordHash(
                  user.userId,
                  upgrade.hash,
                  previousHash
                )
              } else {
                // Read again in the step: the provider has no
                // compare-and-set.
                const account = await provider.users!.findAccount!(user.userId)
                if (account?.passwordHash !== previousHash) return
                await provider.users!.setPasswordHash!(
                  user.userId,
                  upgrade.hash
                )
              }
              await record({
                type: 'password.rehashed',
                userId: user.userId,
                fromHasher: upgrade.from,
                toHasher: upgrade.to,
              })
            })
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
        status: 'authenticated' as const,
        userId: user.userId,
        ...bodyTokens(cookies, tokens, inCookies),
        ...issuedExpiration(tokens),
      }
    },
  })
}
