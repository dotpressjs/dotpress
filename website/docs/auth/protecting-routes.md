# Protecting routes

The auth plugin reads the access token of every request. When it is valid, `ctx.user` and `ctx.auth` are set; otherwise, the request stays anonymous. Guards then decide which routes need a user.

## Guards

```ts twoslash
import { createRouteGroup, defineRoute } from '@dotpress/core'
import { requireAuth, requireRole } from '@dotpress/auth'

declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}
// ---cut---
// One route
defineRoute({
  path: '/profile',
  middlewares: [requireAuth],
  handler: ({ user }) => ({ email: user.email }),
})

// Every route of a group
const admin = createRouteGroup('/admin', [requireRole('admin')])

admin.defineRoute({
  path: '/stats',
  handler: ({ user, auth }) => ({ admin: user.id, roles: auth.roles }),
})
```

| Guard | Without user | Without the right |
| --- | --- | --- |
| `requireAuth` | `401` | — |
| `requireRole(...roles)` | `401` | `403` without one of the roles |
| `requireClient(...clientIds)` | `401` | `403` when the token was issued for another client, see [Clients](./clients) |
| `requireRecentAuth({ maxAge })` | `401` | `403 REAUTHENTICATION_REQUIRED` when the session authenticated more than `maxAge` ago, with `data: { maxAgeSeconds, methods }`; `403 IMPERSONATION_FORBIDDEN` for an [impersonation](./sessions#impersonation) session, which cannot authenticate again |
| `requireMfa({ maxAge? })` | `401` | `403 MFA_REQUIRED` when the session did not satisfy MFA (`mfa` in `amr`, or `mfaVerifiedAt` of its record), within `maxAge` when given |
| `requireAuthMethod(...methods)` | `401` | `403` when the session started with another method (`password`, `token`, `impersonation`…) |
| `forbidImpersonation` | `401` | `403 IMPERSONATION_FORBIDDEN` for an [impersonation](./sessions#impersonation) session |

```ts
// Sensitive actions: a recent login, and never on behalf of the user.
defineRoute({
  method: 'delete',
  path: '/account',
  middlewares: [requireAuth, requireRecentAuth({ maxAge: '10m' }), forbidImpersonation],
  handler: async ({ user }) => deleteAccount(user.id),
})
```

The last authentication of a session is its login (`auth_time`), or a later one recorded with `auth.sessions.markReauthenticated(sessionId, { amr })`, which needs the [sessions store](./sessions#the-sessions-store).

A `401` carries a `WWW-Authenticate: Bearer` header (RFC 6750), with `error="invalid_token"` when the request sent an expired, revoked or invalid token: the client knows it must refresh. Every `401` of the app gets this header, unless it already has one.

The plugin reads the access token from the `Authorization: Bearer` header, then from its cookie in cookie mode. It never reads the request body: a route of the app can receive an `accessToken` field of its own, a third-party token for instance, without side effects.

Guards are [typed middlewares](/concepts/typing#middlewares-that-guarantee-a-value): in the routes using them, directly or through a group, `ctx.user` and `ctx.auth` are defined. They also declare the `bearerAuth` security scheme (`AUTH_SECURITY_SCHEMES`), without `meta.security`: the [OpenAPI document](/services/openapi) marks these routes as secured, and the API reference shows an Authorize button.

## The type of the user

`ctx.user` is what `dataProvider.findUserById()` returns. Describe it once:

```ts
declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}
```

`ctx.auth` holds the access token data:

| Field | Content |
| --- | --- |
| `userId` | The `sub` claim |
| `sessionId` | The session (`sid` claim): see [Sessions and tokens](./sessions) |
| `clientId` | The client application, with the `clients` setting |
| `roles` | The roles of the user |
| `accessTokenId` | The `jti` claim |
| `username` | Only with the `usernameClaim` setting |
| `claims` | Every claim of the token |
| `method`, `amr`, `authTime`, `actor` | How and when the session started, and the actor of an impersonation: see [Session claims](./sessions#session-claims) |
| `session` | The record of the session, with the [sessions store](./sessions#the-sessions-store) |

## Roles

`requireRole()` checks the `roles` array of the user, or its `role` string. When roles are stored elsewhere, `getUserRoles(user)` returns them:

```ts
createAuth({
  // …
  getUserRoles: (user) => user.memberships.map((membership) => membership.role),
})
```

## Routes for everyone, better for users

Without a guard, a route serves anonymous and authenticated users alike: `ctx.user` is then `AuthUser | undefined`.

```ts
defineRoute({
  path: '/articles/:id',
  handler: async ({ req, user }) => {
    const article = await articles.find(req.params.id)
    return { ...article, bookmarked: user ? await bookmarks.has(user.id, article.id) : false }
  },
})
```

## Authentication is not authorization

`requireAuth` proves who the user is, not what they may access. A route that reads `/invoices/:id` must still check that this invoice belongs to the user: otherwise, any user can read any invoice by changing the ID in the URL. It is the most common vulnerability of APIs ([OWASP API1: Broken Object Level Authorization](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/)).

```ts twoslash
import { createRouteGroup, notFoundError } from '@dotpress/core'
import { requireAuth } from '@dotpress/auth'

declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
  }
}
declare const invoices: {
  find(id: string): Promise<{ id: string; customerId: string; total: number } | undefined>
}
// ---cut---
const myInvoices = createRouteGroup('/invoices', [requireAuth])

myInvoices.defineRoute({
  path: '/:id',
  handler: async ({ req, user }) => {
    const invoice = await invoices.find(req.params.id)
    // Not found, rather than forbidden: do not reveal that the invoice exists.
    if (!invoice || invoice.customerId !== user.id) return notFoundError('Invoice not found')
    return invoice
  },
})
```

Check access in the query itself when you can (`WHERE id = ? AND customer_id = ?`), or in a middleware of the group for a whole resource: the [Tasks API example](/examples/tasks-api) checks the membership of a project once, on the `/projects/:projectId` group.

## Reading the cookies yourself

In cookie mode, a route of the app that reads the auth cookies itself must apply the same protection against cross-site requests as the plugin: `await auth.isCookieAuthenticationAllowed(ctx.req)`, which resolves to `false` for a request the plugin would refuse. See [Cookie mode and CSRF](./cookies).
