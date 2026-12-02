import {
  redirect,
  type DotpressRequest,
  type DotpressResponse,
  type RouteGroup,
} from '@dotpress/core'
import type * as z from 'zod'
import { AuthError, routeErrorOf } from '../core/errors.js'
import {
  forbidImpersonation,
  requireAuth,
  requireRecentAuth,
} from '../middlewares.js'
import {
  OAUTH_STATE_TTL,
  OAuthCallbackError,
  type OAuthCallbackResult,
} from '../oauth/service.js'
import type { ResolvedCookieOptions } from '../types.js'
import { limitRequest } from './accounts.js'
import {
  ROUTE_META,
  rateLimitIp,
  requestMeta,
  trustedDeviceTokenOf,
  type RouteContext,
} from './shared.js'

const RECENT_AUTH =
  'Authentication older than 10 minutes (`REAUTHENTICATION_REQUIRED`), or impersonation session (`IMPERSONATION_FORBIDDEN`).'

const MANAGE = [
  requireAuth,
  forbidImpersonation,
  requireRecentAuth({ maxAge: '10m' }),
]

const TOO_MANY = 'Too many requests (`TOO_MANY_REQUESTS`), with `Retry-After`.'

const CALLBACK_DESCRIPTION =
  'Redirects to the `redirectTo` of the flow: with the auth cookies (`mode: cookie`), `?challenge=` (second factor, `POST /auth/mfa/verify`), `?code=` (handoff code, `POST /auth/token`), `?linked=<provider>`, or `?error=<code>` (`OAUTH_STATE_INVALID` for a missing, expired or already used state, `SESSION_REVOKED` for a link whose session ended).'

const CALLBACK_TOO_MANY =
  'Too many callbacks without a valid state from the IP (`TOO_MANY_REQUESTS`), with `Retry-After`. The callbacks of valid flows are not counted.'

/**
 * Name of the cookie of a flow: `__Host-` when the cookies are secure, so
 * that a sibling subdomain cannot plant its own state.
 */
export const oauthStateCookieName = (cookies: ResolvedCookieOptions) =>
  cookies.secure ? '__Host-dotpress_oauth_state' : 'dotpress_oauth_state'

/** Parameters of a callback: string values only. */
const parametersOf = (values: Record<string, unknown>) => {
  const parameters = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') parameters.set(key, value)
  }
  return parameters
}

const withParameters = (url: string, parameters: Record<string, string>) => {
  const target = new URL(url)
  for (const [key, value] of Object.entries(parameters)) {
    target.searchParams.set(key, value)
  }
  return target.href
}

/** Start, callback and link of the OAuth flows. */
export const registerOAuthRoutes = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const oauth = internal.oauth!
  const feature = settings.oauth!
  const rateLimits = settings.rateLimits
  const modes = [
    ...(settings.cookies.enabled ? (['cookie'] as const) : []),
    ...(settings.handoff ? (['body'] as const) : []),
  ]
  const formPost = new Set(
    feature.providers
      .filter((provider) => provider.responseMode === 'form_post')
      .map((provider) => provider.id)
  )

  /**
   * The cookie of a flow: sent back by a cross-site POST for form_post.
   * Host-only on path `/`, as `__Host-` asks.
   */
  const stateCookie = (provider: string) => {
    const crossSite = formPost.has(provider)
    return {
      httpOnly: true,
      secure: settings.cookies.secure || crossSite,
      path: '/',
      sameSite: crossSite ? ('none' as const) : ('lax' as const),
    }
  }

  const setState = (res: DotpressResponse, provider: string, state: string) =>
    res.setCookie(oauthStateCookieName(settings.cookies), state, {
      ...stateCookie(provider),
      maxAge: OAUTH_STATE_TTL,
    })

  const providerParam = (zod: typeof z) =>
    zod.object({
      provider: zod.enum(
        feature.providers.map((provider) => provider.id) as [
          string,
          ...string[],
        ]
      ),
    })

  if (modes.length > 0) {
    group.defineRoute({
      method: 'get',
      path: '/oauth/:provider/start',
      meta: {
        ...ROUTE_META,
        summary: 'Start a login with an OAuth provider',
        responses: {
          302: 'Redirects to the provider.',
          400: 'Missing or invalid `codeChallenge` in `mode: body` (`CODE_CHALLENGE_REQUIRED`, see `handoff.pkce`).',
          429: TOO_MANY,
        },
      },
      schema: (zod) => ({
        params: providerParam(zod as typeof z),
        query: zod.object({
          redirectTo: zod.string().optional(),
          mode: zod.enum(modes as [string, ...string[]]).optional(),
          codeChallenge: zod.string().optional(),
        }),
      }),
      handler: async ({ req, res }) => {
        const limited = await limitRequest(rateLimits, res, [
          ['oauth:ip', rateLimits?.oauth.ip ?? [], rateLimitIp(req)],
        ])
        if (limited) return limited
        try {
          const started = await oauth.start({
            provider: req.params.provider,
            mode: (req.query.mode ?? modes[0]) as 'cookie' | 'body',
            redirectTo: req.query.redirectTo,
            codeChallenge: req.query.codeChallenge,
          })
          setState(res, req.params.provider, started.state)
          return redirect(started.url.href)
        } catch (error) {
          return routeErrorOf(error)
        }
      },
    })
  }

  const callback = async (
    provider: string,
    values: Record<string, unknown>,
    req: DotpressRequest,
    res: DotpressResponse,
    requestId: string
  ) => {
    // Only the callbacks without a valid state count: a counter shared by
    // the clients of one address never blocks a valid flow.
    const onInvalidState = async () => {
      const limited = await limitRequest(rateLimits, res, [
        [
          'oauth-callback:ip',
          rateLimits?.oauth.callbackIp ?? [],
          rateLimitIp(req),
        ],
      ])
      if (limited) throw limited
    }
    const { cookies } = settings
    const name = oauthStateCookieName(cookies)
    const state = req.cookies[name]
    res.clearCookie(name, stateCookie(provider))
    let result: OAuthCallbackResult
    try {
      result = await oauth.callback({
        provider,
        parameters: parametersOf(values),
        state,
        meta: requestMeta(req, requestId),
        trustedDeviceToken: trustedDeviceTokenOf(req, cookies, undefined),
        onInvalidState,
      })
    } catch (error) {
      if (error instanceof OAuthCallbackError) {
        return redirect(
          withParameters(error.redirectTo, { error: error.error.code })
        )
      }
      if (error instanceof AuthError) {
        return redirect(
          withParameters(settings.redirects[0]!.href, { error: error.code })
        )
      }
      throw error
    }
    if (result.intent === 'link') {
      return redirect(withParameters(result.redirectTo, { linked: provider }))
    }
    if (result.mode === 'body') {
      return redirect(withParameters(result.redirectTo, { code: result.code }))
    }
    if (result.result.status === 'mfa_required') {
      return redirect(
        withParameters(result.redirectTo, {
          challenge: result.result.challenge.challengeToken,
        })
      )
    }
    auth.setAuthCookies(res, result.result.tokens)
    return redirect(result.redirectTo)
  }

  group.defineRoute({
    method: 'get',
    path: '/oauth/:provider/callback',
    meta: {
      ...ROUTE_META,
      summary: 'Callback of an OAuth provider',
      responses: { 302: CALLBACK_DESCRIPTION, 429: CALLBACK_TOO_MANY },
    },
    schema: (zod) => ({
      params: providerParam(zod as typeof z),
      query: zod.record(
        zod.string(),
        zod.union([zod.string(), zod.array(zod.string())])
      ),
    }),
    handler: ({ req, res, requestId }) =>
      callback(req.params.provider, req.query, req, res, requestId),
  })

  if (formPost.size > 0) {
    group.defineRoute({
      method: 'post',
      path: '/oauth/:provider/callback',
      meta: {
        ...ROUTE_META,
        summary: 'Callback of an OAuth provider (form_post)',
        responses: { 302: CALLBACK_DESCRIPTION, 429: CALLBACK_TOO_MANY },
      },
      schema: (zod) => ({
        params: providerParam(zod as typeof z),
        body: zod.record(zod.string(), zod.unknown()),
      }),
      handler: ({ req, res, requestId }) =>
        callback(req.params.provider, req.body, req, res, requestId),
    })
  }

  group.defineRoute({
    method: 'post',
    path: '/oauth/:provider/link',
    meta: {
      ...ROUTE_META,
      summary:
        'Start the link of an OAuth provider account to the user: the URL to open',
      responses: { 403: RECENT_AUTH },
    },
    middlewares: MANAGE,
    schema: (zod) => ({
      params: providerParam(zod as typeof z),
      body: zod.object({ redirectTo: zod.string().optional() }),
      response: zod.object({ url: zod.string() }),
    }),
    handler: async ({ req, res, auth: session }) => {
      try {
        const started = await oauth.start({
          provider: req.params.provider,
          mode: 'cookie',
          redirectTo: req.body.redirectTo,
          linkUserId: session.userId,
          linkSessionId: session.sessionId,
        })
        setState(res, req.params.provider, started.state)
        return { url: started.url.href }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}

/** `GET /identities` and `DELETE /identities/:id`. */
export const registerIdentityRoutes = (
  group: RouteGroup,
  { internal }: RouteContext
) => {
  const { identities } = internal.oauth!

  group.defineRoute({
    method: 'get',
    path: '/identities',
    meta: { ...ROUTE_META, summary: 'Provider accounts linked to the user' },
    middlewares: [requireAuth],
    schema: (zod) => ({
      response: zod.object({
        identities: zod.array(
          zod.object({
            id: zod.string(),
            provider: zod.string(),
            email: zod.string().nullable(),
            createdAt: zod.string(),
            lastUsedAt: zod.string().nullable(),
          })
        ),
      }),
    }),
    handler: async ({ auth }) => ({
      identities: (await identities.list(auth.userId)).map((identity) => ({
        ...identity,
        createdAt: identity.createdAt.toISOString(),
        lastUsedAt: identity.lastUsedAt?.toISOString() ?? null,
      })),
    }),
  })

  group.defineRoute({
    method: 'delete',
    path: '/identities/:id',
    meta: {
      ...ROUTE_META,
      summary: 'Unlink a provider account',
      responses: {
        403: RECENT_AUTH,
        404: 'Unknown identity (`IDENTITY_NOT_FOUND`).',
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
        await identities.unlink({
          userId: auth.userId,
          identityId: req.params.id,
          meta: requestMeta(req, requestId, auth.clientId),
        })
        return { status: 'removed' as const }
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}
