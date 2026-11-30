import type { DotpressResponse, RouteGroup } from '@dotpress/core'
import type * as z from 'zod'
import { localeOf } from '../accounts/shared.js'
import { AuthError, routeErrorOf } from '../core/errors.js'
import { countFailure, type Counter } from '../core/rate-limits.js'
import {
  forbidImpersonation,
  lastMfaVerification,
  requireAuth,
  requireRecentAuth,
} from '../middlewares.js'
import type { AuthSession, ResolvedCookieOptions } from '../types.js'
import {
  countRequest,
  countersFor,
  limitRequest,
  stepUpCounters,
} from './accounts.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  bodyTokens,
  issuedExpiration,
  loginResponse,
  rateLimitIp,
  refuseCrossOriginCookieMode,
  requestMeta,
  type RouteContext,
} from './shared.js'

/** Authentication age required to manage the factors. */
const FACTORS_MAX_AGE = '10m'

const TOO_MANY = 'Too many requests (`TOO_MANY_REQUESTS`), with `Retry-After`.'
const INVALID_CHALLENGE =
  'Unknown, expired or exhausted challenge (`INVALID_MFA_CHALLENGE`).'
const NOT_FOUND = 'Unknown factor (`MFA_FACTOR_NOT_FOUND`).'
const RECENT_AUTH =
  'Authentication older than 10 minutes (`REAUTHENTICATION_REQUIRED`), a user with a second factor without one in the last 10 minutes (`MFA_REQUIRED`), or impersonation session (`IMPERSONATION_FORBIDDEN`).'
const IMPERSONATION = 'Impersonation session (`IMPERSONATION_FORBIDDEN`).'

const METHODS = ['totp', 'email', 'sms', 'recovery_code', 'passkey'] as const

/** A WebAuthn response of the browser (`PublicKeyCredential.toJSON()`). */
export const passkeyResponse = (zod: typeof z) =>
  zod.record(zod.string(), zod.unknown())

/**
 * Factor management. The services also require a recent second factor of
 * a user who has one (`mfaVerifiedAtOf()`).
 */
export const MANAGE = [
  requireAuth,
  forbidImpersonation,
  requireRecentAuth({ maxAge: FACTORS_MAX_AGE }),
]

/** The last second factor of a session, for the factor services. */
export const mfaVerifiedAtOf = (auth: AuthSession) => {
  const time = lastMfaVerification(auth)
  return time === undefined ? undefined : new Date(time)
}

/**
 * Sets the cookie of a trusted device, sent to the auth routes only.
 * `SameSite=Lax`: the OAuth and OpenID Connect SSO callbacks are
 * navigations from the provider, which a `Strict` cookie misses. It skips
 * a second factor only after the first one of its user.
 */
const setTrustedDeviceCookie = (
  res: DotpressResponse,
  cookies: ResolvedCookieOptions,
  token: string,
  maxAge: number
) => {
  const { httpOnly, secure, domain, refreshTokenPath } = cookies
  res.setCookie(cookies.trustedDeviceName, token, {
    httpOnly,
    secure,
    domain,
    path: refreshTokenPath,
    sameSite: cookies.refreshTokenSameSite === 'none' ? 'none' : 'lax',
    maxAge,
  })
}

const sendResponse = (zod: typeof z) =>
  zod.object({ factorId: zod.string(), expiresAt: zod.string() })

/** `POST /mfa/send` and `POST /mfa/verify`: the second step of a login. */
export const registerMfaChallengeRoutes = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const services = internal.mfa!
  const { cookies } = settings
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/mfa/send',
    meta: {
      ...ROUTE_META,
      summary: 'Send a code by email or SMS for a login challenge',
      responses: {
        401: INVALID_CHALLENGE,
        404: NOT_FOUND,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        challengeToken: zod.string(),
        factorId: zod.string().optional(),
      }),
      response: sendResponse(zod as typeof z),
    }),
    handler: async ({ req, res, requestId }) => {
      try {
        const userId = await services.challengeUser(req.body.challengeToken)
        // A code by SMS: also per phone number, shared by the accounts
        // that enrolled it.
        const phoneNumber =
          rateLimits && (await services.smsNumber(userId, req.body.factorId))
        const limited = await limitRequest(rateLimits, res, [
          ['mfa-send:user', rateLimits?.mfa.sendCode ?? [], userId],
          [
            'mfa-send:phone',
            rateLimits?.mfa.phoneNumber ?? [],
            phoneNumber || '',
          ],
        ])
        if (limited) return limited
        const sent = await services.mfa.challenge.send({
          challengeToken: req.body.challengeToken,
          factorId: req.body.factorId,
          meta: requestMeta(req, requestId),
          locale: localeOf(req),
        })
        return {
          factorId: sent.factorId,
          expiresAt: sent.expiresAt.toISOString(),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/mfa/verify',
    meta: {
      ...ROUTE_META,
      summary: 'Complete a login with a second factor',
      responses: {
        400: 'Wrong code or passkey (`INVALID_CODE`): the attempt is counted.',
        401: `${INVALID_CHALLENGE} Cloned passkey (\`PASSKEY_COUNTER_INVALID\`).`,
        403: `Account suspended or disabled, or rejected by \`beforeSession\`. ${CROSS_ORIGIN_RESPONSE}`,
        429: `${TOO_MANY} Also after \`rateLimits.mfa.verify\` wrong codes, or attempts, of the user.`,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        challengeToken: zod.string(),
        method: zod.enum(METHODS),
        factorId: zod.string().optional(),
        code: zod.string().optional(),
        response: passkeyResponse(zod as typeof z).optional(),
        rememberDevice: zod.boolean().optional(),
        mode: zod.enum(['body', 'cookie']).optional(),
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
      let counters: Counter[] = []
      try {
        // Wrong codes of a user, across challenges: a password holder
        // opens new ones.
        const userId = await services.challengeUser(req.body.challengeToken)
        counters = await countersFor([
          ['mfa-verify:user', rateLimits?.mfa.verify ?? [], userId],
        ])
        const blocked = await countRequest(rateLimits, res, counters)
        if (blocked) return blocked
        const result = await services.mfa.challenge.verify({
          challengeToken: req.body.challengeToken,
          method: req.body.method,
          factorId: req.body.factorId,
          code: req.body.code,
          response: req.body.response,
          rememberDevice: req.body.rememberDevice,
          meta: requestMeta(req, requestId),
        })
        const inCookies = req.body.mode === 'cookie' && cookies.enabled
        if (inCookies) auth.setAuthCookies(res, result.tokens)
        const device = result.trustedDeviceToken
        if (device && inCookies) {
          setTrustedDeviceCookie(
            res,
            cookies,
            device,
            settings.mfa!.trustedDevices!.ttl
          )
        }
        return {
          status: result.status,
          userId: result.userId,
          ...bodyTokens(cookies, result.tokens, inCookies),
          ...issuedExpiration(result.tokens),
          ...(device && !inCookies && { trustedDeviceToken: device }),
        }
      } catch (error) {
        if (
          rateLimits &&
          error instanceof AuthError &&
          error.code === 'INVALID_CODE'
        ) {
          await countFailure(rateLimits.store, counters)
        }
        return routeErrorOf(error)
      }
    },
  })

  if (internal.passkeys) {
    group.defineRoute({
      method: 'post',
      path: '/mfa/passkey/options',
      meta: {
        ...ROUTE_META,
        summary: 'Options for a passkey of the user of a login challenge',
        responses: {
          401: INVALID_CHALLENGE,
          404: 'No passkey (`PASSKEY_NOT_FOUND`).',
          429: TOO_MANY,
        },
      },
      schema: (zod) => ({
        body: zod.object({ challengeToken: zod.string() }),
        response: zod.object({
          options: zod.record(zod.string(), zod.unknown()),
        }),
      }),
      handler: async ({ req, res }) => {
        const limited = await limitRequest(rateLimits, res, [
          [
            'token-checks:ip',
            rateLimits?.tokenChecks.ip ?? [],
            rateLimitIp(req),
          ],
        ])
        if (limited) return limited
        try {
          return await services.mfa.challenge.passkeyOptions({
            challengeToken: req.body.challengeToken,
          })
        } catch (error) {
          return routeErrorOf(error)
        }
      },
    })
  }
}

/** Factors and recovery codes of the user. */
export const registerMfaFactorRoutes = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const { mfa } = internal.mfa!
  const rateLimits = settings.rateLimits

  group.defineRoute({
    path: '/mfa/factors',
    meta: { ...ROUTE_META, summary: 'Second factors of the user' },
    middlewares: [requireAuth],
    schema: (zod) => ({
      response: zod.array(
        zod.object({
          id: zod.string(),
          type: zod.enum(['totp', 'email', 'sms']),
          label: zod.string().nullable(),
          primary: zod.boolean(),
          verified: zod.boolean(),
          phoneNumber: zod.string().optional(),
          createdAt: zod.string(),
          lastUsedAt: zod.string().nullable(),
        })
      ),
    }),
    handler: async ({ auth }) =>
      (await mfa.factors.list(auth.userId)).map(
        ({ phoneNumber, createdAt, lastUsedAt, ...factor }) => ({
          ...factor,
          ...(phoneNumber !== undefined && { phoneNumber }),
          createdAt: createdAt.toISOString(),
          lastUsedAt: lastUsedAt?.toISOString() ?? null,
        })
      ),
  })

  group.defineRoute({
    method: 'post',
    path: '/mfa/factors',
    meta: {
      ...ROUTE_META,
      summary:
        'Start the enrollment of a factor: a TOTP secret, or a code sent by email or SMS',
      responses: {
        403: `${RECENT_AUTH} Address not verified (\`EMAIL_NOT_VERIFIED\`).`,
        404: 'Factor type not enabled (`MFA_FACTOR_NOT_FOUND`).',
        409: 'Too many factors (`MFA_FACTOR_LIMIT_REACHED`), or already enrolled (`MFA_FACTOR_ALREADY_ENROLLED`).',
        429: TOO_MANY,
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      body: zod
        .object({
          type: zod.enum(['totp', 'email', 'sms']),
          label: zod.string().max(100).optional(),
          /** E.164, for an SMS factor: `+33612345678`. */
          phoneNumber: zod
            .string()
            .regex(/^\+[1-9]\d{7,14}$/, 'Expected an E.164 number.')
            .optional(),
        })
        .refine((body) => body.type !== 'sms' || body.phoneNumber, {
          message: 'Required for an SMS factor.',
          path: ['phoneNumber'],
        }),
      response: zod.object({
        factorId: zod.string(),
        secret: zod.string().optional(),
        otpauthUri: zod.string().optional(),
        challengeToken: zod.string().optional(),
      }),
    }),
    handler: async ({ req, res, auth, requestId }) => {
      if (req.body.type !== 'totp') {
        // A code sent: per user, per address, and per phone number.
        const limited = await limitRequest(rateLimits, res, [
          ['mfa-send:user', rateLimits?.mfa.sendCode ?? [], auth.userId],
          ['mfa-enroll:ip', rateLimits?.mfa.enrollIp ?? [], rateLimitIp(req)],
          [
            'mfa-send:phone',
            rateLimits?.mfa.phoneNumber ?? [],
            req.body.phoneNumber ?? '',
          ],
        ])
        if (limited) return limited
      }
      try {
        return await mfa.factors.startEnrollment({
          userId: auth.userId,
          type: req.body.type,
          label: req.body.label,
          phoneNumber: req.body.phoneNumber,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
          locale: localeOf(req),
        })
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/mfa/factors/:id/confirm',
    meta: {
      ...ROUTE_META,
      summary:
        'Confirm the enrollment of a factor with a code; the first one returns the recovery codes',
      responses: {
        400: 'Wrong code (`INVALID_CODE`).',
        403: RECENT_AUTH,
        404: NOT_FOUND,
        409: 'Already verified (`MFA_FACTOR_ALREADY_ENROLLED`).',
        429: TOO_MANY,
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      body: zod.object({
        code: zod.string(),
        challengeToken: zod.string().optional(),
      }),
      response: zod.object({
        status: zod.literal('enrolled'),
        recoveryCodes: zod.array(zod.string()).optional(),
      }),
    }),
    handler: async ({ req, res, auth, requestId }) => {
      const counters = await stepUpCounters(settings, auth.userId)
      const blocked = await countRequest(rateLimits, res, counters)
      if (blocked) return blocked
      try {
        const { recoveryCodes } = await mfa.factors.confirm({
          userId: auth.userId,
          factorId: req.params.id,
          code: req.body.code,
          challengeToken: req.body.challengeToken,
          sessionId: auth.sessionId,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return {
          status: 'enrolled' as const,
          ...(recoveryCodes && { recoveryCodes }),
        }
      } catch (error) {
        if (
          rateLimits &&
          error instanceof AuthError &&
          error.code === 'INVALID_CODE'
        ) {
          await countFailure(rateLimits.store, counters)
        }
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/mfa/factors/:id/primary',
    meta: {
      ...ROUTE_META,
      summary: 'Make a factor the primary one',
      responses: {
        403: RECENT_AUTH,
        404: NOT_FOUND,
        409: 'Factor not verified (`MFA_FACTOR_NOT_VERIFIED`).',
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      response: zod.object({ status: zod.literal('primary') }),
    }),
    handler: async ({ req, auth }) => {
      try {
        await mfa.factors.setPrimary({
          userId: auth.userId,
          factorId: req.params.id,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
        })
        return { status: 'primary' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'delete',
    path: '/mfa/factors/:id',
    meta: {
      ...ROUTE_META,
      summary: 'Remove a factor; the last one takes the recovery codes',
      responses: { 403: RECENT_AUTH, 404: NOT_FOUND },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      response: zod.object({ status: zod.literal('removed') }),
    }),
    handler: async ({ req, auth, requestId }) => {
      try {
        await mfa.factors.remove({
          userId: auth.userId,
          factorId: req.params.id,
          mfaVerifiedAt: mfaVerifiedAtOf(auth),
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return { status: 'removed' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  group.defineRoute({
    method: 'post',
    path: '/mfa/recovery-codes',
    meta: {
      ...ROUTE_META,
      summary: 'Replace the recovery codes, returned once',
      responses: {
        403: RECENT_AUTH,
        409: 'No verified factor (`MFA_NOT_ENABLED`).',
      },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      response: zod.object({ recoveryCodes: zod.array(zod.string()) }),
    }),
    handler: async ({ auth }) => {
      try {
        return {
          recoveryCodes: await mfa.recoveryCodes.regenerate({
            userId: auth.userId,
            mfaVerifiedAt: mfaVerifiedAtOf(auth),
          }),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** `GET /trusted-devices` and their revocation. */
export const registerTrustedDeviceRoutes = (
  group: RouteGroup,
  { internal }: RouteContext
) => {
  const devices = internal.mfa!.trustedDevices!

  group.defineRoute({
    path: '/trusted-devices',
    meta: { ...ROUTE_META, summary: 'Trusted devices of the user' },
    middlewares: [requireAuth],
    schema: (zod) => ({
      response: zod.array(
        zod.object({
          id: zod.string(),
          label: zod.string(),
          createdAt: zod.string(),
          expiresAt: zod.string(),
        })
      ),
    }),
    handler: async ({ auth }) =>
      (await devices.list(auth.userId)).map((device) => ({
        id: device.id,
        label: device.label,
        createdAt: device.createdAt.toISOString(),
        expiresAt: device.expiresAt.toISOString(),
      })),
  })

  group.defineRoute({
    method: 'delete',
    path: '/trusted-devices/:id',
    meta: {
      ...ROUTE_META,
      summary: 'Revoke a trusted device',
      responses: { 403: 'Impersonation session (`IMPERSONATION_FORBIDDEN`).' },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      params: zod.object({ id: zod.string() }),
      response: zod.object({ revoked: zod.boolean() }),
    }),
    handler: async ({ req, auth }) => ({
      revoked: await devices.revoke({
        userId: auth.userId,
        deviceId: req.params.id,
      }),
    }),
  })

  group.defineRoute({
    method: 'delete',
    path: '/trusted-devices',
    meta: {
      ...ROUTE_META,
      summary: 'Revoke every trusted device of the user',
      responses: { 403: 'Impersonation session (`IMPERSONATION_FORBIDDEN`).' },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      response: zod.object({ revoked: zod.number() }),
    }),
    handler: async ({ auth }) => ({
      revoked: await devices.revokeAll(auth.userId),
    }),
  })
}

/** `POST /step-up/send` and `POST /step-up`. */
export const registerStepUpRoutes = (
  group: RouteGroup,
  { auth: service, settings, internal }: RouteContext
) => {
  const { stepUp, smsNumber } = internal.mfa!
  const { cookies } = settings
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/step-up/send',
    meta: {
      ...ROUTE_META,
      summary: 'Send a code by email or SMS to authenticate the session again',
      responses: { 403: IMPERSONATION, 404: NOT_FOUND, 429: TOO_MANY },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      body: zod.object({ factorId: zod.string().optional() }),
      response: zod.object({
        challengeToken: zod.string(),
        factorId: zod.string(),
        expiresAt: zod.string(),
      }),
    }),
    handler: async ({ req, res, auth, requestId }) => {
      const phoneNumber =
        rateLimits && (await smsNumber(auth.userId, req.body.factorId))
      const limited = await limitRequest(rateLimits, res, [
        ['mfa-send:user', rateLimits?.mfa.sendCode ?? [], auth.userId],
        [
          'mfa-send:phone',
          rateLimits?.mfa.phoneNumber ?? [],
          phoneNumber || '',
        ],
      ])
      if (limited) return limited
      try {
        const sent = await stepUp.send({
          session: auth,
          factorId: req.body.factorId,
          meta: requestMeta(req, requestId, auth.clientId),
          locale: localeOf(req),
        })
        return { ...sent, expiresAt: sent.expiresAt.toISOString() }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })

  if (internal.passkeys) {
    group.defineRoute({
      method: 'post',
      path: '/step-up/passkey/options',
      meta: {
        ...ROUTE_META,
        summary:
          'Options for a passkey of the user, to authenticate the session again',
        responses: {
          403: IMPERSONATION,
          404: 'No passkey (`PASSKEY_NOT_FOUND`).',
        },
      },
      middlewares: [requireAuth, forbidImpersonation],
      schema: (zod) => ({
        response: zod.object({
          challengeToken: zod.string(),
          expiresAt: zod.string(),
          options: zod.record(zod.string(), zod.unknown()),
        }),
      }),
      handler: async ({ req, auth, requestId }) => {
        try {
          const created = await stepUp.passkeyOptions({
            session: auth,
            meta: requestMeta(req, requestId, auth.clientId),
          })
          return { ...created, expiresAt: created.expiresAt.toISOString() }
        } catch (error) {
          return routeErrorOf(error)
        }
      },
    })
  }

  group.defineRoute({
    method: 'post',
    path: '/step-up',
    meta: {
      ...ROUTE_META,
      summary:
        'Authenticate the session again, with the password or a second factor: a new token pair',
      responses: {
        400: 'Wrong code (`INVALID_CODE`).',
        401: 'Wrong password (`INVALID_PASSWORD`), revoked session (`SESSION_REVOKED`), or cloned passkey (`PASSKEY_COUNTER_INVALID`).',
        403: `${IMPERSONATION} ${CROSS_ORIGIN_RESPONSE}`,
        429: `${TOO_MANY} Wrong passwords and codes, and attempts, count in \`rateLimits.stepUp\`; codes also in \`rateLimits.mfa.verify\`.`,
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      body: zod.object({
        method: zod.enum(['password', ...METHODS]),
        password: zod.string().optional(),
        code: zod.string().optional(),
        factorId: zod.string().optional(),
        challengeToken: zod.string().optional(),
        response: passkeyResponse(zod as typeof z).optional(),
        mode: zod.enum(['body', 'cookie']).optional(),
      }),
      response: zod.object({
        accessToken: zod.string().optional(),
        refreshToken: zod.string().optional(),
        expiresIn: zod.number(),
        expiresAt: zod.string(),
        sessionExpiresAt: zod.string().optional(),
        reauthenticatedAt: zod.string(),
        mfaVerifiedAt: zod.string().optional(),
      }),
    }),
    handler: async ({ req, res, auth, requestId }) => {
      const refused = await refuseCrossOriginCookieMode(
        service,
        req,
        req.body.mode
      )
      if (refused) return refused
      const counters = await countersFor([
        ['step-up:user', rateLimits?.stepUp.user ?? [], auth.userId],
        ...(req.body.method === 'password'
          ? []
          : ([
              ['mfa-verify:user', rateLimits?.mfa.verify ?? [], auth.userId],
            ] as const)),
      ])
      const blocked = await countRequest(rateLimits, res, counters)
      if (blocked) return blocked
      const { body } = req
      const meta = requestMeta(req, requestId, auth.clientId)
      try {
        const result =
          body.method === 'password'
            ? await stepUp.verify({
                session: auth,
                meta,
                method: 'password',
                password: body.password ?? '',
              })
            : await stepUp.verify({
                session: auth,
                meta,
                method: body.method,
                code: body.code,
                response: body.response,
                factorId: body.factorId,
                challengeToken: body.challengeToken,
              })
        const inCookies = body.mode === 'cookie' && cookies.enabled
        if (inCookies) service.setAuthCookies(res, result.tokens)
        return {
          ...bodyTokens(cookies, result.tokens, inCookies),
          ...issuedExpiration(result.tokens),
          reauthenticatedAt: result.reauthenticatedAt.toISOString(),
          ...(result.mfaVerifiedAt && {
            mfaVerifiedAt: result.mfaVerifiedAt.toISOString(),
          }),
        }
      } catch (error) {
        if (
          rateLimits &&
          error instanceof AuthError &&
          (error.code === 'INVALID_PASSWORD' || error.code === 'INVALID_CODE')
        ) {
          await countFailure(rateLimits.store, counters)
        }
        return routeErrorOf(error)
      }
    },
  })
}
