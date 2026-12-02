# Dotpress authentication

A private notes API with [Dotpress](https://dotpress.dev) and `@dotpress/auth`, on [Express](https://expressjs.com):

- sign-up with email verification, login, and the access token in the `Authorization` header (mobile apps, other services);
- cookie sessions for browsers: both tokens in `httpOnly` cookies, protected against cross-site request forgery;
- refresh token rotation, with the session revoked when a used refresh token comes back;
- logout of the current device or of every device, effective at once;
- forgotten password reset, password change and email change, with the links sent by email ([`@dotpress/mailer`](https://dotpress.dev/services/mailer));
- routes for authenticated users (`requireAuth`), and for admins (`requireRole('admin')`);
- the OpenAPI document and the Scalar page, with the guarded routes marked as secured.

## Run it

Requires Node.js 22.18 or later: Node.js runs the TypeScript sources directly.

```sh
npx degit dotpressjs/dotpress/examples/auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm run dev
```

Without `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY`, a temporary key pair is generated at startup: the tokens stop working at each restart. `ADMIN_PASSWORD` creates a verified `admin@example.com` account with the `admin` role (`ADMIN_EMAIL` changes its address).

The emails are printed in the console instead of being sent. Their links open the pages of the front-end, at `APP_URL` (`http://localhost:5173` by default), which post the token to the API:

```sh
# The browser that signs up keeps a PKCE verifier; its challenge is the
# base64url SHA-256 of the verifier. Without the verifier, the verification
# link removes the password (set one again with the password reset).
curl -X POST localhost:3000/auth/sign-up -H 'content-type: application/json' \
  -d '{"email":"alice@example.com","password":"correct horse battery staple","codeChallenge":"<challenge>"}'
# { "status": "verification_sent" }: the console prints the link, /verify-email?token=…
curl -X POST localhost:3000/auth/email/verify -H 'content-type: application/json' \
  -d '{"token":"<token of the link>","codeVerifier":"<verifier>"}'
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"alice@example.com","password":"correct horse battery staple"}'
# { "status": "authenticated", "accessToken": "…", "refreshToken": "…", "expiresIn": 900, … }
curl localhost:3000/notes -H 'authorization: Bearer <accessToken>'
```

| Route | Content |
| --- | --- |
| `POST /auth/sign-up` | Creates an unverified account, and sends the verification link |
| `POST /auth/email/verify`, `POST /auth/email/resend` | Verifies the address: the login answers `403 EMAIL_NOT_VERIFIED` until then |
| `POST /auth/password/forgot`, `POST /auth/password/reset` | Forgotten password: a link, then a new password that logs out every device |
| `POST /auth/password/change` | Password change, with the current password: logs out every device |
| `POST /auth/email/change`, `POST /auth/email/change/confirm` | Email change, confirmed by a link sent to the new address, in a session of the user |

`http://localhost:3000/docs` lists every route: log in there, then paste the access token in the Authorize dialog. `npm test` runs the tests, `npm run typecheck` checks the types.

## Deploy

| Variable | Content |
| --- | --- |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` | RSA key pair, PEM encoded (PKCS#8 and SPKI). Required when `NODE_ENV` is `production`. Line breaks may be escaped (`\n`). |
| `JWT_ISSUER` | URL of the API, written in the tokens and checked on every request. One value per environment. |
| `APP_URL` | URL of the front-end the links of the emails open. |
| `PORT` | Defaults to `3000`. |

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
```

Keep the private key in the secrets of your platform, never in the repository. Replace the console provider of the mailer, in `src/server.ts`, with the provider of your email service.

The users, the refresh tokens, the links sent by email and the notes are kept in memory, and the rate limits count the attempts in memory: they are lost at restart, and not shared between instances. Replace `src/store.ts` and `src/notes.ts` with your database, and give the rate limits a shared store (`rateLimits.store`) when you run several instances.

## Body or cookies

The client chooses at login; `username` carries the email:

| Login body | Tokens | Next requests |
| --- | --- | --- |
| `{ username, password }` | in the response body | `Authorization: Bearer <accessToken>`; `POST /auth/refresh` with both tokens in the body |
| `{ username, password, mode: 'cookie' }` | in `httpOnly` cookies, never in the body | the browser sends the cookies; `POST /auth/restore` when the page loads |

In cookie mode, the API accepts the cookies from its own origin only. A front-end served from another origin must be allowed by the `cors` option of the app, with `credentials: true`.

## Files

| File | Content |
| --- | --- |
| `src/auth.ts` | The authentication service (`createAuth()`) with its account features, and the type of `ctx.user` |
| `src/store.ts` | The users, the refresh tokens and the links sent by email (`DataProvider`), to replace with your database |
| `src/routes.ts` | The notes of the user, the admin routes |
| `src/notes.ts` | The notes, to replace with your database |
| `src/keys.ts` | The key pair, from the environment |
| `src/app.ts` | The app, with the auth and OpenAPI plugins |
| `src/server.ts` | The Express server, and the mailer |
| `test/tokens.test.ts` | Body mode: login, refresh, rotation, logout, brute force protection |
| `test/cookies.test.ts` | Cookie mode: cookies, cross-site requests, restore, logout |
| `test/accounts.test.ts` | Sign-up and email verification, password reset and change, email change |
| `test/routes.test.ts` | Notes of each user, roles, OpenAPI |
| `test/keys.test.ts` | The key pair |
| `test/server.test.ts` | Tests over HTTP, on Express |

The [authentication guide](https://dotpress.dev/auth/) covers the other settings: client applications, key rotation, session timeouts, public keys for other services.
