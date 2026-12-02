import type {
  DotpressRequest,
  DotpressResponse,
  RouteGroup,
} from '@dotpress/core'
import type * as z from 'zod'
import {
  allowedRedirect,
  localeOf,
  normalizeEmail,
} from '../accounts/shared.js'
import { AuthError, authRouteError, routeErrorOf } from '../core/errors.js'
import {
  countAttempt,
  countFailure,
  countersOf,
  type Counter,
} from '../core/rate-limits.js'
import {
  forbidImpersonation,
  lastAuthentication,
  lastMfaVerification,
  requireAuth,
} from '../middlewares.js'
import type { ResolvedRateLimit, ResolvedRateLimits } from '../types.js'
import {
  CROSS_ORIGIN_RESPONSE,
  ROUTE_META,
  bodyTokens,
  issuedExpiration,
  loginAnswer,
  loginResponse,
  rateLimitIp,
  refuseCrossOriginCookieMode,
  requestMeta,
  trustedDeviceTokenOf,
  type RouteContext,
} from './shared.js'

/** Age of the authentication that allows an email change without password. */
const EMAIL_CHANGE_MAX_AGE = 10 * 60

const TOO_MANY =
  'Over a rate limit (`TOO_MANY_REQUESTS`), with a `Retry-After` header.'
const INVALID_TOKEN = 'Unknown, expired or used link (`INVALID_TOKEN`).'
const WEAK_PASSWORD =
  'Password against the policy (`WEAK_PASSWORD`, `data.rule`).'

type Check = readonly [
  scope: string,
  limits: readonly ResolvedRateLimit[],
  value: string,
]

/** Counters of the limits of a request; values that are empty are not counted. */
export const countersFor = async (
  checks: readonly Check[]
): Promise<Counter[]> =>
  (
    await Promise.all(
      checks
        .filter(([, , value]) => value !== '')
        .map(([scope, limits, value]) => countersOf(scope, limits, value))
    )
  ).flat()

/**
 * Counts a request: `429 TOO_MANY_REQUESTS` with `Retry-After` when one of
 * its limits is reached, else `undefined`.
 */
export const countRequest = async (
  rateLimits: ResolvedRateLimits | undefined,
  res: DotpressResponse,
  counters: readonly Counter[]
) => {
  if (!rateLimits) return undefined
  const { retryAfter } = await countAttempt(rateLimits.store, counters)
  if (retryAfter === 0) return undefined
  res.setHeader('retry-after', String(retryAfter))
  return authRouteError('TOO_MANY_REQUESTS', { retryAfterSeconds: retryAfter })
}

/** Counts a request against the limits of its values. */
export const limitRequest = async (
  rateLimits: ResolvedRateLimits | undefined,
  res: DotpressResponse,
  checks: readonly Check[]
) => countRequest(rateLimits, res, await countersFor(checks))

/** Limit of the requests that check the token of a link, or a code. */
const tokenCheck = (
  settings: RouteContext['settings'],
  req: DotpressRequest
): Check => [
  'token-checks:ip',
  settings.rateLimits?.tokenChecks.ip ?? [],
  rateLimitIp(req),
]

/** The fields of a session started by an account route. */
const sessionFields = (zod: typeof z) => ({
  userId: zod.string().optional(),
  accessToken: zod.string().optional(),
  refreshToken: zod.string().optional(),
  expiresIn: zod.number().optional(),
  expiresAt: zod.string().optional(),
  sessionExpiresAt: zod.string().optional(),
})

/** `POST /sign-up`. */
export const registerSignUpRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const signUp = internal.accounts.signUp!
  const { cookies } = settings
  const schema = settings.signUp!.schema

  group.defineRoute({
    method: 'post',
    path: '/sign-up',
    meta: {
      ...ROUTE_META,
      summary: 'Create an account with an email and a password',
      responses: {
        202: 'Accepted: a verification link, or a notice for an existing account, is sent. Same answer for every address.',
        400: `${WEAK_PASSWORD} Rejected by \`users.create()\` (\`SIGN_UP_REJECTED\`, \`data.reason\`).`,
        403: `Sign-up closed (\`SIGN_UP_DISABLED\`). ${CROSS_ORIGIN_RESPONSE}`,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        ...(schema?.(zod as typeof z) ?? {}),
        email: zod.email(),
        password: zod.string(),
        redirectTo: zod.string().optional(),
        // Binds the verification link to this browser (`codeVerifier` at
        // `/email/verify`).
        codeChallenge: codeChallenge(zod as typeof z),
        mode: zod.enum(['body', 'cookie']).optional(),
      }),
      response: zod.object({
        status: zod.enum(['verification_sent', 'accepted', 'authenticated']),
        ...sessionFields(zod),
      }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const crossOrigin = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (crossOrigin) return crossOrigin
      if (settings.signUp!.mode === 'closed') {
        return authRouteError('SIGN_UP_DISABLED')
      }
      const limited = await limitRequest(settings.rateLimits, res, [
        ['sign-up:ip', settings.rateLimits?.signUp.ip ?? [], rateLimitIp(req)],
        // Each sign-up sends a message to the address.
        [
          'sign-up:email',
          settings.rateLimits?.signUp.email ?? [],
          normalizeEmail(req.body.email),
        ],
      ])
      if (limited) return limited

      const {
        email,
        password,
        redirectTo,
        mode,
        codeChallenge: challenge,
        ...extra
      } = req.body
      try {
        const result = await signUp.register(
          {
            email,
            password,
            extra,
            redirectTo: allowedRedirect(settings.redirects, redirectTo),
            codeChallenge: challenge,
            meta: requestMeta(req, requestId),
            locale: localeOf(req),
          },
          { logger, background: true }
        )
        if (result.status !== 'authenticated') {
          res.setStatus(202)
          return { status: result.status }
        }
        const inCookies = mode === 'cookie' && cookies.enabled
        if (inCookies) auth.setAuthCookies(res, result.tokens)
        return {
          status: result.status,
          userId: result.userId,
          ...bodyTokens(cookies, result.tokens, inCookies),
          ...issuedExpiration(result.tokens),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** `POST /email/verify`. */
export const registerVerifyEmailRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const verification = internal.accounts.emailVerification!
  const { cookies } = settings

  group.defineRoute({
    method: 'post',
    path: '/email/verify',
    meta: {
      ...ROUTE_META,
      summary: 'Verify an email address with the token of its link',
      description:
        'For an unverified account with a password, the opener proves that they chose it: the `codeVerifier` of the `codeChallenge` sent at sign-up, or the `password` of the account. Without either, the account is claimed by the owner of the address: its password and its credentials are removed (`passwordRemoved: true`), and a password reset sets a new one.',
      responses: {
        400: `${INVALID_TOKEN} A \`codeVerifier\` that does not match, without \`password\` (\`INVALID_CODE_VERIFIER\`): the link stays valid, ask the password.`,
        401: 'Wrong `password` (`INVALID_PASSWORD`): the link stays valid.',
        403: CROSS_ORIGIN_RESPONSE,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        token: zod.string(),
        codeVerifier: codeVerifier(zod as typeof z),
        password: zod.string().optional(),
        mode: zod.enum(['body', 'cookie']).optional(),
      }),
      response: zod.object({
        status: zod.literal('verified'),
        passwordRemoved: zod.literal(true).optional(),
        ...sessionFields(zod),
      }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const crossOrigin = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (crossOrigin) return crossOrigin
      const limited = await limitRequest(settings.rateLimits, res, [
        tokenCheck(settings, req),
      ])
      if (limited) return limited
      try {
        const result = await verification.verify(
          {
            token: req.body.token,
            codeVerifier: req.body.codeVerifier,
            password: req.body.password,
            meta: requestMeta(req, requestId),
            locale: localeOf(req),
          },
          { logger }
        )
        const claimed = result.passwordRemoved && {
          passwordRemoved: true as const,
        }
        if (!result.tokens) return { status: result.status, ...claimed }
        const inCookies = req.body.mode === 'cookie' && cookies.enabled
        if (inCookies) auth.setAuthCookies(res, result.tokens)
        return {
          status: result.status,
          ...claimed,
          userId: result.userId,
          ...bodyTokens(cookies, result.tokens, inCookies),
          ...issuedExpiration(result.tokens),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** Limits of the requests that send an email to an address. */
const emailRequestChecks = (
  settings: RouteContext['settings'],
  email: string,
  req: DotpressRequest
): Check[] => [
  [
    'email-requests:ip',
    settings.rateLimits?.emailRequests.ip ?? [],
    rateLimitIp(req),
  ],
  [
    'email-requests:email',
    settings.rateLimits?.emailRequests.email ?? [],
    normalizeEmail(email),
  ],
]

/**
 * Runs a request that answers the same for every address: a message that
 * cannot be sent is logged, not reported. An address of a domain that logs
 * in with SSO gets `SSO_REQUIRED`: the routing of a domain is public.
 */
const neutral = async (send: () => Promise<void>) => {
  try {
    await send()
    return undefined
  } catch (error) {
    if (error instanceof AuthError && error.code === 'SSO_REQUIRED') {
      return routeErrorOf(error)
    }
    if (!(
      error instanceof AuthError && error.code === 'PROVIDER_UNAVAILABLE'
    )) {
      throw error
    }
    return undefined
  }
}

/** `POST /email/resend`. */
export const registerResendVerificationRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const verification = internal.accounts.emailVerification!

  group.defineRoute({
    method: 'post',
    path: '/email/resend',
    status: 202,
    meta: {
      ...ROUTE_META,
      summary: 'Send a new verification link',
      responses: { 429: TOO_MANY },
    },
    schema: (zod) => ({
      body: zod.object({
        email: zod.email(),
        redirectTo: zod.string().optional(),
      }),
      response: zod.object({ status: zod.literal('accepted') }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const limited = await limitRequest(
        settings.rateLimits,
        res,
        emailRequestChecks(settings, req.body.email, req)
      )
      if (limited) return limited
      await neutral(() =>
        verification.resend(
          {
            email: req.body.email,
            redirectTo: allowedRedirect(
              settings.redirects,
              req.body.redirectTo
            ),
            meta: requestMeta(req, requestId),
            locale: localeOf(req),
          },
          { logger, background: true }
        )
      )
      return { status: 'accepted' as const }
    },
  })
}

/** `POST /password/forgot`. */
export const registerForgotPasswordRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const reset = internal.accounts.passwordReset!

  group.defineRoute({
    method: 'post',
    path: '/password/forgot',
    status: 202,
    meta: {
      ...ROUTE_META,
      summary: 'Send a password reset link',
      responses: { 429: TOO_MANY },
    },
    schema: (zod) => ({
      body: zod.object({
        email: zod.email(),
        redirectTo: zod.string().optional(),
      }),
      response: zod.object({ status: zod.literal('accepted') }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const limited = await limitRequest(
        settings.rateLimits,
        res,
        emailRequestChecks(settings, req.body.email, req)
      )
      if (limited) return limited
      const refused = await neutral(() =>
        reset.request(
          {
            email: req.body.email,
            redirectTo: allowedRedirect(
              settings.redirects,
              req.body.redirectTo
            ),
            meta: requestMeta(req, requestId),
            locale: localeOf(req),
          },
          { logger, background: true }
        )
      )
      if (refused) return refused
      return { status: 'accepted' as const }
    },
  })
}

/** `POST /password/reset`. */
export const registerResetPasswordRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const reset = internal.accounts.passwordReset!
  const { cookies } = settings

  group.defineRoute({
    method: 'post',
    path: '/password/reset',
    meta: {
      ...ROUTE_META,
      summary: 'Set a new password with the token of a reset link',
      responses: {
        400: `${INVALID_TOKEN} ${WEAK_PASSWORD}`,
        403: CROSS_ORIGIN_RESPONSE,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        token: zod.string(),
        password: zod.string(),
        mode: zod.enum(['body', 'cookie']).optional(),
      }),
      response: zod.object({
        status: zod.literal('password_reset'),
        ...sessionFields(zod),
      }),
    }),
    handler: async ({ req, res, requestId }) => {
      const crossOrigin = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (crossOrigin) return crossOrigin
      const limited = await limitRequest(settings.rateLimits, res, [
        tokenCheck(settings, req),
      ])
      if (limited) return limited
      try {
        const result = await reset.complete({
          token: req.body.token,
          password: req.body.password,
          meta: requestMeta(req, requestId),
          locale: localeOf(req),
        })
        if (!result.tokens) return { status: result.status }
        const inCookies = req.body.mode === 'cookie' && cookies.enabled
        if (inCookies) auth.setAuthCookies(res, result.tokens)
        return {
          status: result.status,
          userId: result.userId,
          ...bodyTokens(cookies, result.tokens, inCookies),
          ...issuedExpiration(result.tokens),
        }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

const dateOf = (time: number | undefined) =>
  time === undefined ? undefined : new Date(time)

/** Counters of the wrong current passwords of a user (`rateLimits.stepUp`). */
export const stepUpCounters = (
  settings: RouteContext['settings'],
  userId: string
) =>
  countersFor([
    ['step-up:user', settings.rateLimits?.stepUp.user ?? [], userId],
  ])

/** `POST /password/change`. */
export const registerChangePasswordRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const change = internal.accounts.changePassword
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/password/change',
    meta: {
      ...ROUTE_META,
      summary: 'Change the password of the user, and revoke the other sessions',
      responses: {
        400: WEAK_PASSWORD,
        401: 'Wrong current password (`INVALID_PASSWORD`).',
        403: 'Impersonation session (`IMPERSONATION_FORBIDDEN`), or a user with second factors without one in the last 10 minutes (`MFA_REQUIRED`, see `password.changeRequiresMfa`).',
        409: 'Account without password (`PASSWORD_NOT_SET`).',
        429: TOO_MANY,
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      body: zod.object({
        currentPassword: zod.string(),
        newPassword: zod.string(),
      }),
      response: zod.object({ status: zod.literal('password_changed') }),
    }),
    handler: async ({ req, res, auth, requestId }) => {
      const counters = await stepUpCounters(settings, auth.userId)
      const blocked = await countRequest(rateLimits, res, counters)
      if (blocked) return blocked
      try {
        await change({
          userId: auth.userId,
          currentPassword: req.body.currentPassword,
          newPassword: req.body.newPassword,
          sessionId: auth.sessionId,
          mfaVerifiedAt: dateOf(lastMfaVerification(auth)),
          meta: requestMeta(req, requestId, auth.clientId),
          locale: localeOf(req),
        })
        return { status: 'password_changed' as const }
      } catch (error) {
        if (
          rateLimits &&
          error instanceof AuthError &&
          error.code === 'INVALID_PASSWORD'
        ) {
          await countFailure(rateLimits.store, counters)
        }
        if (error instanceof AuthError && error.code === 'ACCOUNT_NOT_FOUND') {
          return authRouteError('INVALID_PASSWORD')
        }
        return routeErrorOf(error)
      }
    },
  })
}

/** `POST /email/change`. */
export const registerChangeEmailRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const emailChange = internal.accounts.emailChange!
  const { passwords } = internal
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/email/change',
    status: 202,
    meta: {
      ...ROUTE_META,
      summary: 'Send a confirmation link to a new email address',
      responses: {
        401: 'Wrong current password (`INVALID_PASSWORD`).',
        403: 'Without `currentPassword`, an authentication older than 10 minutes (`REAUTHENTICATION_REQUIRED`); a user with a second factor without one in the last 10 minutes (`MFA_REQUIRED`, `data.maxAgeSeconds`); impersonation session (`IMPERSONATION_FORBIDDEN`); the current or the new address belongs to a domain that logs in with SSO (`SSO_REQUIRED`, `data.connectionId`).',
        429: TOO_MANY,
        503: 'The link could not be sent (`PROVIDER_UNAVAILABLE`).',
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      body: zod.object({
        newEmail: zod.email(),
        currentPassword: zod.string().optional(),
        redirectTo: zod.string().optional(),
      }),
      response: zod.object({ status: zod.literal('accepted') }),
    }),
    handler: async ({ req, res, auth, logger, requestId }) => {
      const { newEmail, currentPassword } = req.body
      const limited = await limitRequest(
        rateLimits,
        res,
        emailRequestChecks(settings, newEmail, req)
      )
      if (limited) return limited

      if (currentPassword === undefined) {
        if (
          Date.now() - lastAuthentication(auth) >
          EMAIL_CHANGE_MAX_AGE * 1000
        ) {
          return authRouteError('REAUTHENTICATION_REQUIRED', {
            maxAgeSeconds: EMAIL_CHANGE_MAX_AGE,
            methods: ['password'],
          })
        }
      } else {
        const counters = await stepUpCounters(settings, auth.userId)
        const blocked = await countRequest(rateLimits, res, counters)
        if (blocked) return blocked
        const account = await settings.dataProvider.users!.findAccount!(
          auth.userId
        )
        if (!(await passwords.verify(currentPassword, account?.passwordHash))) {
          if (rateLimits) await countFailure(rateLimits.store, counters)
          return authRouteError('INVALID_PASSWORD')
        }
      }

      try {
        await emailChange.request(
          {
            userId: auth.userId,
            newEmail,
            redirectTo: allowedRedirect(
              settings.redirects,
              req.body.redirectTo
            ),
            mfaVerifiedAt: dateOf(lastMfaVerification(auth)),
            meta: requestMeta(req, requestId, auth.clientId),
            locale: localeOf(req),
          },
          { logger }
        )
      } catch (error) {
        if (error instanceof AuthError && error.code === 'ACCOUNT_NOT_FOUND') {
          return authRouteError('INVALID_PASSWORD')
        }
        return routeErrorOf(error)
      }
      return { status: 'accepted' as const }
    },
  })
}

/** `POST /email/change/confirm`. */
export const registerConfirmEmailChangeRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const emailChange = internal.accounts.emailChange!

  group.defineRoute({
    method: 'post',
    path: '/email/change/confirm',
    meta: {
      ...ROUTE_META,
      summary: 'Confirm a new email address with the token of its link',
      description:
        'Needs a session of the user who asked the change: a link asked by another account for the address of the reader answers `INVALID_TOKEN`, and stays valid.',
      responses: {
        400: `${INVALID_TOKEN} A link asked for another account.`,
        403: 'Impersonation session (`IMPERSONATION_FORBIDDEN`); the current or the new address belongs to a domain that logs in with SSO (`SSO_REQUIRED`, `data.connectionId`).',
        409: 'Another account uses the address (`EMAIL_TAKEN`).',
        429: TOO_MANY,
      },
    },
    middlewares: [requireAuth, forbidImpersonation],
    schema: (zod) => ({
      body: zod.object({ token: zod.string() }),
      response: zod.object({ status: zod.literal('email_changed') }),
    }),
    handler: async ({ req, res, auth, logger, requestId }) => {
      const limited = await limitRequest(settings.rateLimits, res, [
        tokenCheck(settings, req),
      ])
      if (limited) return limited
      try {
        await emailChange.confirm(
          {
            token: req.body.token,
            userId: auth.userId,
            meta: requestMeta(req, requestId, auth.clientId),
            locale: localeOf(req),
          },
          { logger }
        )
        return { status: 'email_changed' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

const LOGIN_REJECTED =
  'Account suspended or disabled, or rejected by `beforeSession` or `clients.isUserRoleAllowed`. No second factor while `mfa.required` asks one (`MFA_ENROLLMENT_REQUIRED`).'

/** PKCE challenge (S256, base64url SHA-256). */
const codeChallenge = (zod: typeof z) =>
  zod
    .string()
    .regex(/^[\w-]{43}$/, 'Expected a base64url SHA-256 (S256).')
    .optional()

/** PKCE verifier (RFC 7636: 43 to 128 characters). */
const codeVerifier = (zod: typeof z) =>
  zod
    .string()
    .regex(/^[\w.~-]{43,128}$/)
    .optional()

/** `POST /magic-link`. */
export const registerRequestMagicLinkRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  const magicLink = internal.accounts.magicLink!
  const { clients } = settings

  group.defineRoute({
    method: 'post',
    path: '/magic-link',
    status: 202,
    meta: {
      ...ROUTE_META,
      summary: 'Send a login link',
      responses: { 429: TOO_MANY },
    },
    schema: (zod) => ({
      body: zod.object({
        email: zod.email(),
        redirectTo: zod.string().optional(),
        codeChallenge: codeChallenge(zod as typeof z),
        ...(clients && {
          clientId: clients.required
            ? zod.enum(clients.allowed as [string, ...string[]])
            : zod.enum(clients.allowed as [string, ...string[]]).optional(),
        }),
      }),
      response: zod.object({ status: zod.literal('accepted') }),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const { email, redirectTo, codeChallenge: challenge } = req.body
      const clientId = (req.body as { clientId?: string }).clientId
      const limited = await limitRequest(
        settings.rateLimits,
        res,
        emailRequestChecks(settings, email, req)
      )
      if (limited) return limited
      const refused = await neutral(() =>
        magicLink.request(
          {
            email,
            redirectTo: allowedRedirect(settings.redirects, redirectTo),
            codeChallenge: challenge,
            clientId,
            meta: requestMeta(req, requestId, clientId),
            locale: localeOf(req),
          },
          { logger, background: true }
        )
      )
      if (refused) return refused
      return { status: 'accepted' as const }
    },
  })
}

/** `POST /magic-link/verify`. */
export const registerVerifyMagicLinkRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const magicLink = internal.accounts.magicLink!
  const { cookies } = settings

  group.defineRoute({
    method: 'post',
    path: '/magic-link/verify',
    meta: {
      ...ROUTE_META,
      summary: 'Log in with the token of a login link',
      responses: {
        400: `${INVALID_TOKEN} Missing or wrong \`codeVerifier\` (\`INVALID_CODE_VERIFIER\`). Rejected by \`users.create()\` (\`SIGN_UP_REJECTED\`).`,
        401: LOGIN_REJECTED,
        403: `${LOGIN_REJECTED} Sign-up closed (\`SIGN_UP_DISABLED\`). ${CROSS_ORIGIN_RESPONSE}`,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        token: zod.string(),
        codeVerifier: codeVerifier(zod as typeof z),
        mode: zod.enum(['body', 'cookie']).optional(),
        trustedDeviceToken: zod.string().optional(),
      }),
      response: loginResponse(zod as typeof z),
    }),
    handler: async ({ req, res, logger, requestId }) => {
      const crossOrigin = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (crossOrigin) return crossOrigin
      const limited = await limitRequest(settings.rateLimits, res, [
        tokenCheck(settings, req),
      ])
      if (limited) return limited
      try {
        const result = await magicLink.verify(
          {
            token: req.body.token,
            codeVerifier: req.body.codeVerifier,
            meta: requestMeta(req, requestId),
            locale: localeOf(req),
            trustedDeviceToken: trustedDeviceTokenOf(
              req,
              cookies,
              req.body.trustedDeviceToken
            ),
          },
          { logger }
        )
        return loginAnswer({ auth, settings }, res, result, req.body.mode)
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** `POST /token`: exchange of a handoff code. */
export const registerExchangeHandoffRoute = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const handoff = internal.accounts.handoff!
  const { cookies } = settings

  group.defineRoute({
    method: 'post',
    path: '/token',
    meta: {
      ...ROUTE_META,
      summary: 'Exchange a handoff code for a session',
      responses: {
        400: 'Unknown, expired or used code (`INVALID_TOKEN`). Missing or wrong `codeVerifier` (`INVALID_CODE_VERIFIER`).',
        401: LOGIN_REJECTED,
        403: `${LOGIN_REJECTED} ${CROSS_ORIGIN_RESPONSE}`,
        429: TOO_MANY,
      },
    },
    schema: (zod) => ({
      body: zod.object({
        code: zod.string(),
        codeVerifier: codeVerifier(zod as typeof z),
        mode: zod.enum(['body', 'cookie']).optional(),
        trustedDeviceToken: zod.string().optional(),
      }),
      response: loginResponse(zod as typeof z),
    }),
    handler: async ({ req, res, requestId }) => {
      const crossOrigin = await refuseCrossOriginCookieMode(
        auth,
        req,
        req.body.mode
      )
      if (crossOrigin) return crossOrigin
      const limited = await limitRequest(settings.rateLimits, res, [
        tokenCheck(settings, req),
      ])
      if (limited) return limited
      try {
        const result = await handoff.exchange({
          code: req.body.code,
          codeVerifier: req.body.codeVerifier,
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
