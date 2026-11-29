# @dotpress/auth

Authentication for [Dotpress](https://dotpress.dev): password login with JWT access tokens and refresh token rotation, `httpOnly` cookie sessions protected against cross-site request forgery, rate limits, and a typed `ctx.user`. Optional features: sign-up, email verification, password reset, magic links, multi-factor authentication, passkeys, social login (OAuth) and enterprise SSO (OIDC, SAML). Works with any database through a small data provider, and on any adapter.

> 🚧 Dotpress V2 is in beta (`2.0.0-beta`): the API is complete, and changes before 2.0.0 only from feedback. Until then, install this package with the `beta` tag: without it, `@dotpress/auth` is the 1.x.

```sh
npm install @dotpress/auth@beta @dotpress/core zod
```

```ts
import { createApp, defineRoute } from '@dotpress/core'
import { authPlugin, createAuth, requireAuth } from '@dotpress/auth'

declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}

const auth = createAuth({
  keys: {
    privateKey: process.env.JWT_PRIVATE_KEY!, // PKCS#8 PEM
    publicKey: process.env.JWT_PUBLIC_KEY!, // SPKI PEM
  },
  issuer: 'https://api.example.com', // checked on every request
  dataProvider, // your users and refresh tokens
  cookies: { enabled: true, accessTokenInCookie: true }, // for browsers
})

defineRoute({
  path: '/profile',
  middlewares: [requireAuth],
  handler: ({ user }) => user, // AuthUser
})

const app = await createApp({ adapter, plugins: [authPlugin(auth)] })
// POST /auth/login, /auth/refresh, /auth/restore, /auth/logout, GET /auth/me
```

## Documentation

- [Authentication](https://dotpress.dev/auth/): the data provider, protecting routes, sessions and tokens, sign-up, email verification, password reset, magic links, multi-factor authentication, step-up, passkeys, social login, enterprise SSO, messages, cookie mode and CSRF, clients, passwords and brute force, events, keys and rotation
- [Security checklist](https://dotpress.dev/auth/security)
- [Auth reference](https://dotpress.dev/reference/auth): every setting, route, error and contract
- [Migrate from v1](https://dotpress.dev/reference/migrate-from-v1#authentication)

## License

MIT
