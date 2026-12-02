# Dotpress SaaS authentication

A multi-tenant API with [Dotpress](https://dotpress.dev) and every feature of `@dotpress/auth`, on [Hono](https://hono.dev), over a real SQL database: SQLite through `node:sqlite`, built in Node.js, without any database dependency.

- sign-up with email verification, login with the tokens in the body or in `httpOnly` cookies, refresh rotation, logout, the sessions of the user;
- password reset and change, email change;
- magic links; a client that sends a PKCE `codeChallenge` binds its link to the device that asked for it;
- multi-factor authentication: authenticator apps (TOTP), codes by email, recovery codes, trusted devices, and the step-up of a session;
- passkeys (WebAuthn): a login without password;
- social login with Google and GitHub, when their clients are configured, and the handoff codes of the apps (`POST /auth/token`);
- enterprise SSO per organization, over OpenID Connect or SAML 2.0, for a domain proven with a DNS record: just-in-time provisioning of the members, enforcement for the domain once an owner logged in with the connection;
- organizations and their projects, reachable by their members only, invitations by email, with a second factor or a recent login for the sensitive routes;
- impersonation by the administrators, an audit log of every auth event, rate limits counted in the database.

The SQL data provider implements every store of `@dotpress/auth`, `transaction()` and `recordEvent()`, and passes its conformance suite (`describeDataProvider()`). It is an API only: the front-end, at `APP_URL`, has the pages the emails link to and the pages the OAuth and SSO flows end on.

## Run it

Requires Node.js 22.18 or later: Node.js runs the TypeScript sources directly, and provides `node:sqlite`.

```sh
npx degit dotpressjs/dotpress/examples/saas-auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm run dev
```

`npm run dev` sets `NODE_ENV=development`: the missing keys and URLs get development defaults, with a warning. Without it (`npm start`), the keys, `API_URL` and `APP_URL` are required, and the URLs must be https. Without `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY`, a temporary key pair signs the tokens: they stop working at each restart. Without `AUTH_SECRET_KEY`, a public development key encrypts the secrets. The database is created in `data/saas-auth.db`.

| Variable | Development default | Content |
| --- | --- | --- |
| `NODE_ENV` | — | `development` allows the defaults of this column, and http URLs. |
| `PORT` | `3000` | Port of the server. |
| `API_URL` | `http://localhost:$PORT` | Public URL of the API: `iss` of the tokens, base of the OAuth and SSO callbacks. |
| `APP_URL` | `http://localhost:5173` | URL of the front-end: links of the emails, end of the OAuth and SSO flows, origin of the passkeys, the only origin allowed by CORS and trusted for the cookies. |
| `DATABASE_PATH` | `data/saas-auth.db` | The SQLite file. |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` | generated | RSA key pair, PEM encoded (PKCS#8 and SPKI). Line breaks may be escaped (`\n`). |
| `AUTH_SECRET_KEY`, `AUTH_SECRET_KEY_ID` | development key, `1` | 32 random bytes, base64 encoded (`openssl rand -base64 32`): encrypts the TOTP secrets, the state of the OAuth and SSO flows, and the client secrets of the SSO connections. |
| `TRUSTED_PROXIES` | — | Addresses or CIDR ranges of the reverse proxies, comma separated (`10.0.0.0/8,::1`): behind them, `X-Forwarded-For` gives the client address of the rate limits and the sessions. A malformed entry (`10.0.0.0/`, a prefix beyond 32 or 128) stops the startup. |
| `PASSKEY_RP_ID` | host of `APP_URL` | Domain of the passkeys: the host of the front-end, or a parent domain. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | — | Sign in with Google. Redirect URI: `$API_URL/auth/oauth/google/callback`. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | — | Sign in with GitHub. Redirect URI: `$API_URL/auth/oauth/github/callback`. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | `admin@example.com`, — | Creates an administrator at startup, to try impersonation and the audit log. |

The emails, with their links and codes, are printed in the console instead of being sent. The expired rows (rate limit counters, tokens, sessions, invitations) are deleted at startup, then every hour.

## Walkthrough

Sign up, verify the address with the token of the link printed in the console, and log in. The sign-up sends a PKCE `codeChallenge`, and the verification its `codeVerifier`: they prove that the link is opened by the browser that chose the password; elsewhere, the verification sends the `password` of the account instead. A link opened without either verifies the address but removes the password (`"passwordRemoved": true`): someone else may have signed up with the address, and its owner sets a password with a reset.

```sh
VERIFIER=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
curl -X POST localhost:3000/auth/sign-up -H 'content-type: application/json' \
  -d '{"email":"ada@acme.com","password":"correct horse battery staple","name":"Ada","codeChallenge":"'$CHALLENGE'"}'
# { "status": "verification_sent" }: the console prints /verify-email?token=…
curl -X POST localhost:3000/auth/email/verify -H 'content-type: application/json' \
  -d '{"token":"<token of the link>","codeVerifier":"'$VERIFIER'"}'
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"ada@acme.com","password":"correct horse battery staple"}'
# { "status": "authenticated", "accessToken": "…", "refreshToken": "…", … }
export TOKEN='<accessToken>'
```

Create an organization, and a project. The domain is a claim until a DNS record proves it: the answer gives the TXT record to publish. Public mailbox domains (`gmail.com`…) are refused, and a user owns 5 organizations at most:

```sh
curl -X POST localhost:3000/orgs -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme","domain":"acme.com"}'
# { …, "domainVerified": false,
#   "domainVerification": { "type": "TXT", "name": "_dotpress-challenge.acme.com", "value": "dotpress-domain-verification=…" } }
curl -X POST localhost:3000/orgs/acme/projects -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Roadmap"}'
curl localhost:3000/orgs/acme/projects -H "authorization: Bearer $TOKEN"
```

Once the record is published, prove the domain:

```sh
curl -X POST localhost:3000/orgs/acme/domain/verify -H "authorization: Bearer $TOKEN"
# { …, "domainVerified": true }, or 422 DOMAIN_NOT_VERIFIED while the record is missing
```

Invite a colleague: the answer is the same whether the address has an account or not. The email links to `$APP_URL/invitations/accept?token=…`, whose page posts the token with the access token of the invited address:

```sh
curl -X POST localhost:3000/orgs/acme/invitations -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"email":"bob@example.com"}'
# 202 { "status": "invitation_sent" }
curl -X POST localhost:3000/invitations/accept -H "authorization: Bearer $BOB_TOKEN" -H 'content-type: application/json' \
  -d '{"token":"<token of the link>"}'
# { "orgId": "acme", "role": "member" }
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

Changing the SSO connection of an organization asks a proven domain, and a second factor verified within 10 minutes (`requireMfa()`): step up the current session, then use the new access token. The connection is checked before it is stored (`400 INVALID_SSO_CONNECTION`), and its client secret is encrypted with `AUTH_SECRET_KEY`:

```sh
curl -X POST localhost:3000/auth/step-up -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"method":"totp","code":"123456"}'
export TOKEN='<accessToken of the step-up>'
curl -X PUT localhost:3000/orgs/acme/sso -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"connection":{"protocol":"oidc","issuer":"https://acme.okta.com","clientId":"…","clientSecret":"…"},"enforced":false,"jit":true}'
```

Register the redirect URI `$API_URL/auth/sso/acme/oidc/callback` at the IdP. A SAML connection takes `{ "protocol": "saml", "idpEntityId", "idpSsoUrl", "idpCertificates": ["<PEM>"], "trustEmail": true }`; its IdP reads `GET /auth/sso/acme/saml/metadata`. `trustEmail` states that the IdP verifies the addresses it asserts: without it, a SAML login matches no account by its address. OpenID Connect relies on the `email_verified` claim; for an IdP that verifies its addresses but sends no such claim, the connection takes `"trustEmail": true` too (an explicit `"email_verified": false` is still refused).

A connection is enforced (`"enforced": true`) once an owner logged in with it: a broken connection would lock the whole domain out (`409 SSO_NOT_TESTED` before). A changed connection must be tested again. Enforcing it ends the sessions the addresses of the domain opened another way (password, magic link, passkey, social login), refresh tokens included: the owner who enforces it logs in again with the IdP. From then on:

```sh
curl -X POST localhost:3000/auth/sso/discover -H 'content-type: application/json' -d '{"email":"bob@acme.com"}'
# { "connectionId": "acme", "enforced": true }: the login page opens /auth/sso/acme/start
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"ada@acme.com","password":"correct horse battery staple"}'
# 403 { "error": "SSO_REQUIRED", "data": { "connectionId": "acme" } }
```

When an enforced connection breaks anyway (the IdP is gone, its certificate expired), nobody of the domain can log in to fix it. Run on the server, with the `DATABASE_PATH` of the app:

```sh
npm run cli -- sso:unenforce acme
```

The addresses of the domain log in with their password again; the audit log records `organization.sso_unenforced`. An owner then fixes the connection, logs in with it, and enforces it again.

A client secret that no longer opens (its key left `AUTH_SECRET_KEY`) makes the connection unavailable, with an error in the log: no SSO login and no enforcement for the domain, whose other logins go on, until an owner sets the connection again. `GET /orgs` shows it as `"ssoUnavailable": true`.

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
| `GET /orgs`, `POST /orgs` | `requireAuth` | The organizations of the user; a new one, owned by its creator (5 at most), with an unproven `domain` and its TXT record. `403 PUBLIC_EMAIL_DOMAIN`, `403 ORGANIZATION_LIMIT`. |
| `POST /orgs/:orgId/domain/verify` | owner, `forbidImpersonation` | Proves the domain with its TXT record `_dotpress-challenge.<domain>` (10 checks per hour). `422 DOMAIN_NOT_VERIFIED`, `409` when another organization proved it. |
| `GET /orgs/:orgId/projects`, `POST /orgs/:orgId/projects` | member | The projects of an organization. Other users get `404`. |
| `DELETE /orgs/:orgId/projects/:projectId` | owner, `requireRecentAuth({ maxAge: '10m' })` | Deletes a project: a recent login, or a step-up with the password. |
| `POST /orgs/:orgId/invitations` | owner, `forbidImpersonation` | Invites `{ email, role? }` by email: always `202`, 20 invitations per owner per day (`429`). |
| `POST /invitations/accept` | `requireAuth`, `forbidImpersonation` | Joins with the token of an invitation (`{ token }`), for its own verified address, within 7 days. `400 INVALID_INVITATION`. |
| `PUT /orgs/:orgId/sso`, `DELETE /orgs/:orgId/sso` | owner, `forbidImpersonation`, `requireMfa({ maxAge: '10m' })` | The SSO connection of the organization: `{ connection, enforced, jit }`. Enforcing it ends the other sessions of the domain. `403 DOMAIN_NOT_VERIFIED`, `400 INVALID_SSO_CONNECTION`, `409 SSO_NOT_TESTED`. |
| `POST /admin/impersonate` | `requireRole('admin')`, `forbidImpersonation`, `requireRecentAuth()` | Tokens of a 30-minute session as another user (`{ userId }`), with the admin in the `act` claim. |
| `GET /admin/audit-events` | `requireRole('admin')` | The last 50 events of the audit log. |
| `POST /impersonation/end` | `requireAuth` | Ends the current impersonation. |

An SSO login is refused (`SSO_REJECTED`) for an organization whose domain is unproven, and for an address outside its domain or that the IdP did not verify. An existing account of the domain that never verified its address joins the organization at its SSO login: `@dotpress/auth` claims it, removing the password, sessions, passkeys, linked accounts and second factors set before (someone else may have opened it).

## Files

| File | Content |
| --- | --- |
| `src/config.ts` | The settings, from the environment, with the development defaults |
| `src/db/schema.sql` | The tables: users, organizations, memberships, invitations, projects, and the tables of the auth |
| `src/db/database.ts` | The SQLite connection: statements, `atomic()`, and transactions across awaits |
| `src/db/provider.ts` | The SQL data provider: every store, `transaction()`, `recordEvent()` |
| `src/db/rate-limits.ts` | The rate limit counters in the database, also the SAML replay store |
| `src/db/maintenance.ts` | The deletion of the expired rows; the lifting of a broken SSO enforcement |
| `src/db/tenants.ts` | Organizations, memberships, invitations, projects, the audit log |
| `src/auth.ts` | The auth service, with every feature, and the type of `ctx.user` |
| `src/sso.ts` | The SSO connections of the organizations, and the provisioning of their members |
| `src/safe-fetch.ts` | The fetch of the requests to the IdPs of the tenants: public https hosts only, connected at the address checked |
| `src/secret-cipher.ts` | The encryption of the client secrets of the SSO connections |
| `src/client-ip.ts` | The client address behind the trusted proxies; an IPv6 client counts per /64 network |
| `src/routes.ts` | The organizations, the invitations, the admin routes |
| `src/app.ts` | The app, on any Hono adapter, with CORS for the front-end |
| `src/server.ts` | The Node.js server, the mailer, the pruning and the administrator account |
| `src/cli.ts` | Maintenance commands: `npm run cli -- sso:unenforce <orgId>` |

## Tests

`npm test` runs them, each on a fresh in-memory database; `npm run typecheck` checks the types.

| File | Content |
| --- | --- |
| `test/conformance.test.ts` | The conformance suite of `@dotpress/auth` on the SQL provider, every feature required |
| `test/database.test.ts` | Nested transactions, requests held during a transaction, the rate limit store, the pruning |
| `test/accounts.test.ts` | Sign-up, verification, login in both modes, brute force protection, password reset and change |
| `test/mfa.test.ts` | TOTP, recovery codes, trusted devices, email codes, `requireMfa()` and `requireRecentAuth()` with step-up |
| `test/passkeys.test.ts` | Registration and login with a virtual authenticator, cloned passkeys |
| `test/oauth.test.ts` | Sign in with Google against a fake provider, cookie mode, handoff code with PKCE |
| `test/sso.test.ts` | OIDC provisioning and its refusals, enforcement, SAML login and its trust of the addresses, metadata |
| `test/magic-link.test.ts` | Magic links bound to their device |
| `test/tenants.test.ts` | Domain proof, tenant isolation, owners and members, invitations, impersonation |
| `test/security.test.ts` | Regressions of the security reviews: domain takeover, account pre-hijack, SSO configuration and enforcement, the fetch of the IdPs (DNS rebinding), the client address |
| `test/server.test.ts` | The Node.js server over HTTP behind a proxy, the settings |
| `test/support/fake-saml-idp.ts` | A SAML IdP in memory, signing its responses with `xml-crypto` |

## Before production

- Give the key pair (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`) and `AUTH_SECRET_KEY` from the secrets of your platform, never from the repository. To rotate `AUTH_SECRET_KEY`, list the new key first in `secrets.keys` (`src/auth.ts`) and in `createSecretCipher()` (`src/app.ts`), and keep the old one until the data it encrypted is gone.
- Replace the console provider of the mailer, in `src/server.ts`, with the provider of your email service.
- Behind a reverse proxy or a load balancer, set `TRUSTED_PROXIES`: otherwise every client shares the IP rate limits of the proxy address. `getIp` (`nodeClientIp()` of `src/client-ip.ts`) gives an IPv6 client as its /64 network, which the session records keep too.
- Several instances share the database: the rate limit counters and the SAML replay store, in the `rate_limits` table, are shared too. With another database, keep a shared store (`rateLimits.store`): see [A shared store](https://dotpress.dev/auth/passwords#a-shared-store). The memory store of `@dotpress/core` counts per instance.
- SQLite runs one writer at a time: `src/db/database.ts` queues the transactions of the requests on its single connection, and opens them with `BEGIN IMMEDIATE`. The queries of `src/db/provider.ts` are SQLite SQL: on PostgreSQL, port `json_each()` (to `unnest()` of an array parameter), `IS ?` (to `IS NOT DISTINCT FROM`) and `rowid`, keep `RETURNING` and the guarded `UPDATE … WHERE` statements, and give each transaction its own connection of the pool; MySQL has no `RETURNING` either, so the single-use consumptions need `SELECT … FOR UPDATE` in a transaction. Run the conformance suite on the port.
- The schema is applied at startup, with `CREATE … IF NOT EXISTS`: an existing database does not get new columns. Use migrations.
- Go through the [security checklist](https://dotpress.dev/auth/security).
