# Dotpress SaaS authentication

A multi-tenant API with [Dotpress](https://dotpress.dev) and every feature of `@dotpress/auth`, on [Hono](https://hono.dev), over a real SQL database: SQLite through `node:sqlite`, built in Node.js, without any database dependency.

- sign-up with email verification, login with the tokens in the body or in `httpOnly` cookies, refresh rotation, logout, the sessions of the user;
- password reset and change, email change;
- magic links, bound with PKCE to the device that asked for them;
- multi-factor authentication: authenticator apps (TOTP), codes by email, recovery codes, trusted devices, and the step-up of a session;
- passkeys (WebAuthn): a login without password;
- social login with Google and GitHub, when their clients are configured, and the handoff codes of the apps (`POST /auth/token`);
- enterprise SSO per organization, over OpenID Connect or SAML 2.0: just-in-time provisioning of the members, enforcement for the domain of the organization;
- impersonation by the administrators, an audit log of every auth event, rate limits counted in the database;
- organizations and their projects, reachable by their members only, with a second factor or a recent login for the sensitive routes.

The SQL data provider implements every store of `@dotpress/auth`, `transaction()` and `recordEvent()`, and passes its conformance suite (`describeDataProvider()`). It is an API only: the front-end, at `APP_URL`, has the pages the emails link to and the pages the OAuth and SSO flows end on.

## Run it

Requires Node.js 22.18 or later: Node.js runs the TypeScript sources directly, and provides `node:sqlite`.

```sh
npx degit dotpressjs/dotpress/examples/saas-auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm start
```

The database is created in `data/saas-auth.db`. Without `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY`, a temporary key pair signs the tokens: they stop working at each restart. Without `AUTH_SECRET_KEY`, a development key encrypts the secrets. Both are required when `NODE_ENV` is `production`.

| Variable | Default | Content |
| --- | --- | --- |
| `PORT` | `3000` | Port of the server. |
| `API_URL` | `http://localhost:$PORT` | Public URL of the API: `iss` of the tokens, base of the OAuth and SSO callbacks. |
| `APP_URL` | `http://localhost:5173` | URL of the front-end: links of the emails, end of the OAuth and SSO flows, origin of the passkeys. |
| `DATABASE_PATH` | `data/saas-auth.db` | The SQLite file. |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` | generated | RSA key pair, PEM encoded (PKCS#8 and SPKI). Line breaks may be escaped (`\n`). |
| `AUTH_SECRET_KEY`, `AUTH_SECRET_KEY_ID` | development key, `1` | 32 random bytes, base64 encoded (`openssl rand -base64 32`): encrypts the TOTP secrets and the state of the OAuth and SSO flows. |
| `PASSKEY_RP_ID` | host of `APP_URL` | Domain of the passkeys: the host of the front-end, or a parent domain. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | — | Sign in with Google. Redirect URI: `$API_URL/auth/oauth/google/callback`. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | — | Sign in with GitHub. Redirect URI: `$API_URL/auth/oauth/github/callback`. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | `admin@example.com`, — | Creates an administrator at startup, to try impersonation and the audit log. |

The emails, with their links and codes, are printed in the console instead of being sent.

## Walkthrough

Sign up, verify the address with the token of the link printed in the console, and log in:

```sh
curl -X POST localhost:3000/auth/sign-up -H 'content-type: application/json' \
  -d '{"email":"ada@acme.com","password":"correct horse battery staple","name":"Ada"}'
# { "status": "verification_sent" }: the console prints /verify-email?token=…
curl -X POST localhost:3000/auth/email/verify -H 'content-type: application/json' \
  -d '{"token":"<token of the link>"}'
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"ada@acme.com","password":"correct horse battery staple"}'
# { "status": "authenticated", "accessToken": "…", "refreshToken": "…", … }
export TOKEN='<accessToken>'
```

Create an organization for your domain, and a project:

```sh
curl -X POST localhost:3000/orgs -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme","domain":"acme.com"}'
curl -X POST localhost:3000/orgs/acme/projects -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Roadmap"}'
curl localhost:3000/orgs/acme/projects -H "authorization: Bearer $TOKEN"
```

Enroll an authenticator app: add the `otpauthUri` to the app (or the `secret`), then confirm with its code. The answer has the recovery codes, shown once:

```sh
curl -X POST localhost:3000/auth/mfa/factors -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"type":"totp"}'
# { "factorId": "…", "secret": "…", "otpauthUri": "otpauth://totp/…" }
curl -X POST localhost:3000/auth/mfa/factors/<factorId>/confirm -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"code":"123456"}'
```

The next login answers `{ "status": "mfa_required", "challengeToken": "…" }`, completed by `POST /auth/mfa/verify` with `{ "challengeToken", "method": "totp", "code" }`, or `"method": "recovery_code"`.

Changing the SSO connection of an organization asks a second factor verified within 10 minutes (`requireMfa()`): step up the current session, then use the new access token:

```sh
curl -X POST localhost:3000/auth/step-up -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"method":"totp","code":"123456"}'
export TOKEN='<accessToken of the step-up>'
curl -X PUT localhost:3000/orgs/acme/sso -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"connection":{"protocol":"oidc","issuer":"https://acme.okta.com","clientId":"…","clientSecret":"…"},"enforced":true,"jit":true}'
```

Register the redirect URI `$API_URL/auth/sso/acme/oidc/callback` at the IdP. A SAML connection takes `{ "protocol": "saml", "idpEntityId", "idpSsoUrl", "idpCertificates": ["<PEM>"] }`; its IdP reads `GET /auth/sso/acme/saml/metadata`. From then on:

```sh
curl -X POST localhost:3000/auth/sso/discover -H 'content-type: application/json' -d '{"email":"bob@acme.com"}'
# { "connectionId": "acme", "enforced": true }: the login page opens /auth/sso/acme/start
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"ada@acme.com","password":"correct horse battery staple"}'
# 403 { "error": "SSO_REQUIRED", "data": { "connectionId": "acme" } }
```

As the administrator (`ADMIN_PASSWORD`), open a session as another user, and read the audit log:

```sh
curl -X POST localhost:3000/admin/impersonate -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"userId":"<id of the user>"}'
curl localhost:3000/admin/audit-events -H "authorization: Bearer $ADMIN_TOKEN"
```

## Routes

The auth plugin serves the `/auth` routes of every feature: see the [authentication guide](https://dotpress.dev/auth/). The app adds:

| Route | Guard | Content |
| --- | --- | --- |
| `GET /orgs`, `POST /orgs` | `requireAuth` | The organizations of the user; a new one, owned by its creator. Its `domain` must be the one of the creator's address. |
| `GET /orgs/:orgId/projects`, `POST /orgs/:orgId/projects` | member | The projects of an organization. Other users get `404`. |
| `DELETE /orgs/:orgId/projects/:projectId` | owner, `requireRecentAuth({ maxAge: '10m' })` | Deletes a project: a recent login, or a step-up with the password. |
| `POST /orgs/:orgId/members` | owner | Adds an existing account, `{ email, role? }`. |
| `PUT /orgs/:orgId/sso`, `DELETE /orgs/:orgId/sso` | owner, `forbidImpersonation`, `requireMfa({ maxAge: '10m' })` | The SSO connection of the organization: `{ connection, enforced, jit }`. |
| `POST /admin/impersonate` | `requireRole('admin')`, `forbidImpersonation`, `requireRecentAuth()` | Tokens of a 30-minute session as another user (`{ userId }`), with the admin in the `act` claim. |
| `GET /admin/audit-events` | `requireRole('admin')` | The last 50 events of the audit log. |
| `POST /impersonation/end` | `requireAuth` | Ends the current impersonation. |

## Files

| File | Content |
| --- | --- |
| `src/config.ts` | The settings, from the environment, with the development defaults |
| `src/db/schema.sql` | The tables: users, organizations, memberships, projects, and the tables of the auth |
| `src/db/database.ts` | The SQLite connection: statements, `atomic()`, and transactions across awaits |
| `src/db/provider.ts` | The SQL data provider: every store, `transaction()`, `recordEvent()` |
| `src/db/rate-limits.ts` | The rate limit counters in the database, also the SAML replay store |
| `src/db/tenants.ts` | Organizations, memberships, projects, the audit log |
| `src/auth.ts` | The auth service, with every feature, and the type of `ctx.user` |
| `src/sso.ts` | The SSO connections of the organizations, and the provisioning of their members |
| `src/routes.ts` | The organizations, the admin routes |
| `src/app.ts` | The app, on any Hono adapter |
| `src/server.ts` | The Node.js server, the mailer and the administrator account |

## Tests

`npm test` runs them, each on a fresh in-memory database; `npm run typecheck` checks the types.

| File | Content |
| --- | --- |
| `test/conformance.test.ts` | The conformance suite of `@dotpress/auth` on the SQL provider, every feature required |
| `test/database.test.ts` | Nested transactions, requests held during a transaction, the rate limit store |
| `test/accounts.test.ts` | Sign-up, verification, login in both modes, brute force protection, password reset and change |
| `test/mfa.test.ts` | TOTP, recovery codes, trusted devices, email codes, `requireMfa()` and `requireRecentAuth()` with step-up |
| `test/passkeys.test.ts` | Registration and login with a virtual authenticator, cloned passkeys |
| `test/oauth.test.ts` | Sign in with Google against a fake provider, cookie mode, handoff code with PKCE |
| `test/sso.test.ts` | OIDC provisioning and its refusals, enforcement, SAML login and replay, metadata |
| `test/magic-link.test.ts` | Magic links bound to their device |
| `test/tenants.test.ts` | Tenant isolation, owners and members, impersonation |
| `test/server.test.ts` | The Node.js server over HTTP, the settings |
| `test/support/fake-saml-idp.ts` | A SAML IdP in memory, signing its responses with `xml-crypto` |

## Before production

- Give the key pair (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`) and `AUTH_SECRET_KEY` from the secrets of your platform, never from the repository. To rotate `AUTH_SECRET_KEY`, list the new key first in `secrets.keys` (`src/auth.ts`) and keep the old one until the data it encrypted is gone.
- Replace the console provider of the mailer, in `src/server.ts`, with the provider of your email service.
- Several instances share the database: the rate limit counters and the SAML replay store, in the `rate_limits` table, are shared too. With another database, keep a shared store (`rateLimits.store`): see [A shared store](https://dotpress.dev/auth/passwords#a-shared-store). The memory store of `@dotpress/core` counts per instance.
- SQLite runs one writer at a time: `src/db/database.ts` queues the transactions of the requests on its single connection. On PostgreSQL or MySQL, give each transaction its own connection of the pool; the queries of `src/db/provider.ts` stay the same, with their placeholders.
- An organization claims its email domain from the address of its creator. Prove the ownership of a domain (a DNS record) before trusting it for SSO routing and provisioning, and encrypt the client secrets of the SSO connections in the database.
- Go through the [security checklist](https://dotpress.dev/auth/security).
