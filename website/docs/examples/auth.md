# Authentication

A private notes API with `@dotpress/auth`, on Express:

- sign-up with email verification, login, and the access token in the `Authorization` header, for mobile apps and other services;
- cookie sessions for browsers: both tokens in `httpOnly` cookies, protected against cross-site request forgery;
- refresh token rotation, with the session revoked when a used refresh token comes back;
- logout of the current device or of every device, effective at once;
- forgotten password reset, password change and email change, with the links sent by email ([`@dotpress/mailer`](/services/mailer));
- routes for authenticated users (`requireAuth`), and for admins (`requireRole('admin')`);
- the OpenAPI document and the Scalar page, with the guarded routes marked as secured.

Source: [`examples/auth`](https://github.com/dotpressjs/dotpress/tree/main/examples/auth).

## Run it

```sh
npx degit dotpressjs/dotpress/examples/auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm run dev
```

Without `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY`, a temporary key pair is generated at startup: tokens stop working at each restart. `ADMIN_PASSWORD` creates a verified `admin@example.com` account with the `admin` role (`ADMIN_EMAIL` changes its address).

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
# { "status": "authenticated", "userId": "…", "accessToken": "…", "refreshToken": "…", "expiresIn": 900, … }
curl localhost:3000/notes -H 'authorization: Bearer <accessToken>'
```

`http://localhost:3000/docs` lists every route: log in there, then paste the access token in the Authorize dialog.

## The service

`createAuth()` with the keys, the issuer, the data provider and the account features: [sign-up](/auth/sign-up), [email verification and change](/auth/email-verification), [password reset and change](/auth/password-reset), with their emails sent by a mailer ([messages and links](/auth/messages)). The type of `ctx.user` is declared here, once:

```ts file="<root>/../examples/auth/src/auth.ts"
```

The data provider (`src/store.ts`) keeps the users, the refresh tokens and the links sent by email in memory, with the `users` and `tokens` [stores](/auth/data-provider#the-stores): replace it with your database, as in the [SQL data provider](/auth/data-provider#an-sql-data-provider) of the Tasks API.

## The app

```ts file="<root>/../examples/auth/src/app.ts"
```

## The routes

The routes of the app: each user only sees their own notes, and only admins list the users. The account routes come from the auth plugin.

```ts file="<root>/../examples/auth/src/routes.ts"
```

## Body or cookies

The client chooses at login; `username` carries the email:

| Login body | Tokens | Next requests |
| --- | --- | --- |
| `{ username, password }` | in the response body | `Authorization: Bearer <accessToken>`; `POST /auth/refresh` with both tokens in the body |
| `{ username, password, mode: 'cookie' }` | in `httpOnly` cookies, never in the body | the browser sends the cookies; `POST /auth/restore` when the page loads |

In cookie mode, the API accepts the cookies from its own origin only. A front-end served from another origin must be allowed by the `cors` option of the app, with `credentials: true`.

## Before production

- Give the key pair in `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY`, from the secrets of your platform, the URL of the API in `JWT_ISSUER`, and the URL of the front-end in `APP_URL`.
- Replace the console provider of the mailer, in `src/server.ts`, with the provider of your email service.
- Replace the in-memory stores with your database, and give the rate limits a [shared store](/auth/passwords#a-shared-store) when you run several instances.
- Go through the [security checklist](/auth/security).

## Learn more

- [Authentication](/auth/)
- [Sessions and tokens](/auth/sessions)
- [Cookie mode and CSRF](/auth/cookies)
- [Protecting routes](/auth/protecting-routes)
- [Sign-up](/auth/sign-up)
- [Messages and links](/auth/messages)
