import {
  redirect,
  text,
  type DotpressRequest,
  type DotpressResponse,
  type RouteGroup,
} from '@dotpress/core'
import { AuthError, routeErrorOf } from '../core/errors.js'
import {
  SSO_STATE_TTL,
  SsoCallbackError,
  type SsoCallbackResult,
} from '../sso/service.js'
import type { SsoConnection } from '../sso/types.js'
import type { ResolvedCookieOptions } from '../types.js'
import { limitRequest } from './accounts.js'
import {
  ROUTE_META,
  rateLimitIp,
  requestMeta,
  trustedDeviceTokenOf,
  type RouteContext,
} from './shared.js'

const TOO_MANY = 'Too many requests (`TOO_MANY_REQUESTS`), with `Retry-After`.'
const NOT_CONFIGURED = 'Unknown or disabled connection (`SSO_NOT_CONFIGURED`).'
const CALLBACK_DESCRIPTION =
  'Redirects to the `redirectTo` of the flow: with the auth cookies (`mode: cookie`), `?challenge=` (second factor, `POST /auth/mfa/verify`), `?code=` (handoff code, `POST /auth/token`), or `?error=<code>` (`OAUTH_STATE_INVALID` for an expired or already used state).'
const CALLBACK_TOO_MANY =
  'Too many callbacks without a valid state from the IP, IdP-initiated SAML responses included (`TOO_MANY_REQUESTS`), with `Retry-After`. The callbacks of valid flows are not counted.'

/**
 * Name of the cookie of a flow: `__Host-` when the cookies are secure, so
 * that a sibling subdomain cannot plant its own state.
 */
export const ssoStateCookieName = (cookies: ResolvedCookieOptions) =>
  cookies.secure ? '__Host-dotpress_sso_state' : 'dotpress_sso_state'

/** String values of a query or a form. */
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

/** `POST /sso/discover`: the SSO routing of an address. */
export const registerSsoDiscoverRoute = (
  group: RouteGroup,
  { settings, internal }: RouteContext
) => {
  if (!settings.sso!.discover) return
  const sso = internal.sso!
  const rateLimits = settings.rateLimits

  group.defineRoute({
    method: 'post',
    path: '/sso/discover',
    meta: {
      ...ROUTE_META,
      summary: 'The single sign-on connection of an email address',
      responses: { 429: TOO_MANY },
    },
    schema: (zod) => ({
      body: zod.object({ email: zod.string().email() }),
      response: zod.union([
        zod.object({ connectionId: zod.string(), enforced: zod.boolean() }),
        zod.object({ connectionId: zod.null() }),
      ]),
    }),
    handler: async ({ req, res }) => {
      const limited = await limitRequest(rateLimits, res, [
        ['sso:ip', rateLimits?.sso.ip ?? [], rateLimitIp(req)],
      ])
      if (limited) return limited
      const discovery = await sso.discover(req.body.email)
      return discovery
        ? {
            connectionId: discovery.connectionId,
            enforced: discovery.enforced,
          }
        : { connectionId: null }
    },
  })
}

/** Start, callbacks and metadata of the SSO connections. */
export const registerSsoRoutes = (
  group: RouteGroup,
  { auth, settings, internal }: RouteContext
) => {
  const sso = internal.sso!
  const rateLimits = settings.rateLimits
  const modes = [
    ...(settings.cookies.enabled ? (['cookie'] as const) : []),
    ...(settings.handoff ? (['body'] as const) : []),
  ]

  /**
   * SAML posts the response cross-site: its cookie must be `SameSite=None`.
   * Host-only on path `/`, as `__Host-` asks.
   */
  const stateCookie = (protocol: SsoConnection['protocol']) => {
    const crossSite = protocol === 'saml'
    return {
      httpOnly: true,
      secure: settings.cookies.secure || crossSite,
      path: '/',
      sameSite: crossSite ? ('none' as const) : ('lax' as const),
    }
  }

  if (modes.length > 0) {
    group.defineRoute({
      method: 'get',
      path: '/sso/:connectionId/start',
      meta: {
        ...ROUTE_META,
        summary: 'Start a login with a single sign-on connection',
        responses: {
          302: 'Redirects to the identity provider.',
          400: 'Missing or invalid `codeChallenge` in `mode: body` (`CODE_CHALLENGE_REQUIRED`, see `handoff.pkce`).',
          404: NOT_CONFIGURED,
          429: TOO_MANY,
        },
      },
      schema: (zod) => ({
        params: zod.object({ connectionId: zod.string() }),
        query: zod.object({
          redirectTo: zod.string().optional(),
          mode: zod.enum(modes as [string, ...string[]]).optional(),
          codeChallenge: zod.string().optional(),
        }),
      }),
      handler: async ({ req, res }) => {
        const limited = await limitRequest(rateLimits, res, [
          ['sso:ip', rateLimits?.sso.ip ?? [], rateLimitIp(req)],
        ])
        if (limited) return limited
        try {
          const started = await sso.start({
            connectionId: req.params.connectionId,
            mode: (req.query.mode ?? modes[0]) as 'cookie' | 'body',
            redirectTo: req.query.redirectTo,
            codeChallenge: req.query.codeChallenge,
          })
          res.setCookie(ssoStateCookieName(settings.cookies), started.state, {
            ...stateCookie(started.protocol),
            maxAge: SSO_STATE_TTL,
          })
          return redirect(started.url.href)
        } catch (error) {
          return routeErrorOf(error)
        }
      },
    })
  }

  const finish = async (
    connectionId: string,
    protocol: SsoConnection['protocol'],
    values: Record<string, unknown>,
    req: DotpressRequest,
    res: DotpressResponse,
    requestId: string
  ) => {
    // Only the callbacks without a valid state count: a counter shared by
    // the clients of one address never blocks a valid flow.
    const onInvalidState = async () => {
      const limited = await limitRequest(rateLimits, res, [
        ['sso-callback:ip', rateLimits?.sso.callbackIp ?? [], rateLimitIp(req)],
      ])
      if (limited) throw limited
    }
    const { cookies } = settings
    const name = ssoStateCookieName(cookies)
    const state = req.cookies[name]
    if (state !== undefined) res.clearCookie(name, stateCookie(protocol))
    let result: SsoCallbackResult
    try {
      result = await sso.finish({
        connectionId,
        protocol,
        parameters: parametersOf(values),
        state,
        meta: requestMeta(req, requestId),
        trustedDeviceToken: trustedDeviceTokenOf(req, cookies, undefined),
        onInvalidState,
      })
    } catch (error) {
      if (error instanceof SsoCallbackError) {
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
    // 303: the browser follows the SAML POST with a GET.
    return redirect(result.redirectTo, { status: 303 })
  }

  group.defineRoute({
    method: 'get',
    path: '/sso/:connectionId/oidc/callback',
    meta: {
      ...ROUTE_META,
      summary: 'Callback of an OpenID Connect connection',
      responses: { 302: CALLBACK_DESCRIPTION, 429: CALLBACK_TOO_MANY },
    },
    schema: (zod) => ({
      params: zod.object({ connectionId: zod.string() }),
      query: zod.record(
        zod.string(),
        zod.union([zod.string(), zod.array(zod.string())])
      ),
    }),
    handler: ({ req, res, requestId }) =>
      finish(req.params.connectionId, 'oidc', req.query, req, res, requestId),
  })

  group.defineRoute({
    method: 'post',
    path: '/sso/:connectionId/saml/acs',
    meta: {
      ...ROUTE_META,
      summary: 'Assertion Consumer Service of a SAML connection (HTTP-POST)',
      responses: { 303: CALLBACK_DESCRIPTION, 429: CALLBACK_TOO_MANY },
    },
    schema: (zod) => ({
      params: zod.object({ connectionId: zod.string() }),
      body: zod.record(zod.string(), zod.unknown()),
    }),
    handler: ({ req, res, requestId }) =>
      finish(req.params.connectionId, 'saml', req.body, req, res, requestId),
  })

  group.defineRoute({
    method: 'get',
    path: '/sso/:connectionId/saml/metadata',
    meta: {
      ...ROUTE_META,
      summary: 'Service provider metadata of a SAML connection',
      responses: { 200: 'SAML metadata (XML).', 404: NOT_CONFIGURED },
    },
    schema: (zod) => ({
      params: zod.object({ connectionId: zod.string() }),
    }),
    handler: async ({ req }) => {
      try {
        const xml = await sso.metadata(req.params.connectionId)
        return text(xml, {
          headers: { 'content-type': 'application/samlmetadata+xml' },
        })
      } catch (error) {
        return routeErrorOf(error)
      }
    },
  })
}
