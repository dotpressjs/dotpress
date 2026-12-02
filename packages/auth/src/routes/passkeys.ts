import type { RouteGroup } from '@dotpress/core'
import type * as z from 'zod'
import { routeErrorOf } from '../core/errors.js'
import { forbidImpersonation, requireAuth } from '../middlewares.js'
import { limitRequest } from './accounts.js'
import { MANAGE, mfaVerifiedAtOf, passkeyResponse } from './mfa.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  loginAnswer,
  loginResponse,
  rateLimitIp,
  refuseCrossOriginCookieMode,
  requestMeta,
  trustedDeviceTokenOf,
  type RouteContext,
} from './shared.js'

const TOO_MANY = 'Too many requests (`TOO_MANY_REQUESTS`), with `Retry-After`.'
const VERIFICATION_FAILED =
  'Invalid response, or unknown, expired or used challenge (`PASSKEY_VERIFICATION_FAILED`).'
const NOT_FOUND = 'Unknown passkey (`PASSKEY_NOT_FOUND`).'
const RECENT_AUTH =
  'Authentication older than 10 minutes (`REAUTHENTICATION_REQUIRED`), with `mfa` a user with a second factor without one in the last 10 minutes (`MFA_REQUIRED`), or impersonation session (`IMPERSONATION_FORBIDDEN`).'

const challengeResponse = (zod: typeof z) =>
  zod.object({
    challengeToken: zod.string(),
    expiresAt: zod.string(),
    options: zod.record(zod.string(), zod.unknown()),
  })

const passkeyInfo = (zod: typeof z) =>
  zod.object({
    id: zod.string(),
    name: zod.string(),
    deviceType: zod.enum(['singleDevice', 'multiDevice']),
    backedUp: zod.boolean(),
    transports: zod.array(zod.string()),
    createdAt: zod.string(),
    lastUsedAt: zod.string().nullable(),
  })

/** `POST /passkeys/login/options` and `POST /passkeys/login`. */
export const registerPasskeyLoginRoutes = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const passkeys = internal.passkeys!
  if (!settings.passkeys!.options.passwordless) return
  const { cookies } = settings
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/passkeys/login/options',
    meta: {
      ...ROUTE_META,
      summary: 'Options to log in with a passkey',
      responses: { 429: TOO_MANY },
    },
    schema: (zod) => ({ response: challengeResponse(zod as typeof z) }),
    handler: async ({ req, res, requestId }) => {
      const limited = await limitRequest(rateLimits, res, [
        ['passkeys:ip', rateLimits?.passkeys.ip ?? [], rateLimitIp(req)],
      ])
      if (limited) return limited
      const created = await passkeys.login.options({
        meta: requestMeta(req, requestId),
      })
      return { ...created, expiresAt: created.expiresAt.toISOString() }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/passkeys/login',
    meta: {
      ...ROUTE_META,
      summary: 'Log in with a passkey',
      responses: {
        401: `${VERIFICATION_FAILED} Cloned passkey (\`PASSKEY_COUNTER_INVALID\`).`,
        403: `Account suspended or disabled, or rejected by \`beforeSession\`. ${CROSS_ORIGIN_RESPONSE}`,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        challengeToken: zod.string(),
        response: passkeyResponse(zod as typeof z),
        mode: zod.enum(['body', 'cookie']).optional(),
        trustedDeviceToken: zod.string().optional(),
      }),
      response: loginResponse(zod as typeof z),
    }),
    handler: async ({ req, res, requestId }) => {
      const refused = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (refused) return refused
      const limited = await limitRequest(rateLimits, res, [
        ['token-checks:ip', rateLimits?.tokenChecks.ip ?? [], rateLimitIp(req)],
      ])
      if (limited) return limited
      try {
        const result = await passkeys.login.verify({
          challengeToken: req.body.challengeToken,
          response: req.body.response,
          meta: requestMeta(req, requestId),
          trustedDeviceToken: trustedDeviceTokenOf(
            req,
            cookies,
            req.body.trustedDeviceToken
          ),
        })
        return loginAnswer({ auth, settings }, res, result, req.body.mode)
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** Registration, list, rename and removal of the passkeys of the user. */
export const registerPasskeyRoutes = (
  group: RouteGroup,
  { internal }: RouteContext
) => {
  const passkeys = internal.passkeys!

  group.defineRoute({
    method: 'post',
    path: '/passkeys/registration/options',
    meta: {
      ...ROUTE_META,
      summary: 'Options to create a passkey',
      responses: {
        403: RECENT_AUTH,
        409: 'Maximum number of passkeys (`PASSKEY_LIMIT_REACHED`).',
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({ response: challengeResponse(zod as typeof z) }),
    handler: async ({ req, auth, requestId }) => {
      try {
        const created = await passkeys.registration.options({
          userId: auth.userId,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return { ...created, expiresAt: created.expiresAt.toISOString() }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/passkeys/registration',
    meta: {
      ...ROUTE_META,
      summary: 'Create a passkey',
      responses: {
        401: VERIFICATION_FAILED,
        403: RECENT_AUTH,
        409: 'Passkey already registered (`PASSKEY_ALREADY_REGISTERED`), or maximum number of passkeys (`PASSKEY_LIMIT_REACHED`).',
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      body: zod.object({
        challengeToken: zod.string(),
        response: passkeyResponse(zod as typeof z),
        name: zod.string().max(100).optional(),
      }),
      response: zod.object({
        passkeyId: zod.string(),
        recoveryCodes: zod.array(zod.string()).optional(),
      }),
    }),
    handler: async ({ req, auth, requestId }) => {
      try {
        const created = await passkeys.registration.verify({
          userId: auth.userId,
          challengeToken: req.body.challengeToken,
          response: req.body.response,
          name: req.body.name,
          sessionId: auth.sessionId,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return {
          passkeyId: created.passkeyId,
          ...(created.recoveryCodes && {
            recoveryCodes: created.recoveryCodes,
          }),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'get',
    path: '/passkeys',
    meta: { ...ROUTE_META, summary: 'Passkeys of the user' },
    middlewares: [requireAuth],
    schema: (zod) => ({
      response: zod.object({
        passkeys: zod.array(passkeyInfo(zod as typeof z)),
      }),
    }),
    handler: async ({ auth }) => ({
      passkeys: (await passkeys.list(auth.userId)).map((passkey) => ({
        ...passkey,
        createdAt: passkey.createdAt.toISOString(),
        lastUsedAt: passkey.lastUsedAt?.toISOString() ?? null,
      })),
    }),
  })

  group.defineRoute({
    method: 'patch',
    path: '/passkeys/:id',
    meta: {
      ...ROUTE_META,
      summary: 'Rename a passkey',
      responses: {
        403: 'Impersonation session (`IMPERSONATION_FORBIDDEN`).',
        404: NOT_FOUND,
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      body: zod.object({ name: zod.string().trim().min(1).max(100) }),
      response: zod.object({ status: zod.literal('renamed') }),
    }),
    handler: async ({ req, auth }) => {
      try {
        await passkeys.rename({
          userId: auth.userId,
          passkeyId: req.params.id,
          name: req.body.name,
        })
        return { status: 'renamed' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'delete',
    path: '/passkeys/:id',
    meta: {
      ...ROUTE_META,
      summary: 'Remove a passkey',
      responses: {
        403: RECENT_AUTH,
        404: NOT_FOUND,
        409: 'Last way to log in of the account (`LAST_LOGIN_METHOD`).',
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      response: zod.object({ status: zod.literal('removed') }),
    }),
    handler: async ({ req, auth, requestId }) => {
      try {
        await passkeys.remove({
          userId: auth.userId,
          passkeyId: req.params.id,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return { status: 'removed' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}
