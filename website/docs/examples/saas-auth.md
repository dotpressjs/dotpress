# SaaS authentication

A multi-tenant API with every feature of `@dotpress/auth`, on Hono, over SQLite through `node:sqlite`, built in Node.js:

- sign-up with email verification, login with the tokens in the body or in `httpOnly` cookies, password reset and change, email change;
- [magic links](/auth/magic-link); a client that sends a PKCE `codeChallenge` binds its link to the device that asked for it;
- [multi-factor authentication](/auth/mfa): authenticator apps, codes by email, recovery codes, trusted devices, and the [step-up](/auth/step-up) of a session;
- [passkeys](/auth/passkeys): a login without password;
- [social login](/auth/oauth) with Google and GitHub, and the [handoff codes](/auth/magic-link#handoff-codes) of the apps;
- [enterprise SSO](/auth/sso) per organization, over OpenID Connect or SAML 2.0, for a domain proven with a DNS record, with just-in-time provisioning, and enforcement once an owner logged in with the connection;
- impersonation by the administrators, an audit log of every [event](/auth/events), rate limits counted in the database;
- organizations and their projects, reachable by their members only, invitations by email, with `requireMfa()` and `requireRecentAuth()` on the sensitive routes.

The SQL data provider implements every [store](/auth/data-provider#the-stores), `transaction()` and `recordEvent()`, and passes the [conformance suite](/auth/data-provider#conformance).

Source: [`examples/saas-auth`](https://github.com/dotpressjs/dotpress/tree/main/examples/saas-auth).

## Run it

```sh
npx degit dotpressjs/dotpress/examples/saas-auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm run dev
```

`npm run dev` sets `NODE_ENV=development`: the missing `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`, `AUTH_SECRET_KEY`, `API_URL` and `APP_URL` get development defaults, with a warning. Without it (`npm start`), they are required, and the URLs must be https. Behind a reverse proxy, `TRUSTED_PROXIES` lists its addresses or CIDR ranges: `X-Forwarded-For` then gives the client address. A malformed entry (`10.0.0.0/`, a prefix beyond 32 or 128) stops the startup. The IP rate limits count an IPv6 client per /64 network. Google and GitHub sign-in turn on with `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. The database is created in `data/saas-auth.db`. The README of the example lists every variable, and walks through the flows with `curl`.

The emails, with their links and codes, are printed in the console. The sign-up binds its verification link to the client with a PKCE pair: without the `codeVerifier` nor the password of the account, the link verifies the address but removes the password, which someone else may have chosen:

```sh
VERIFIER=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
curl -X POST localhost:3000/auth/sign-up -H 'content-type: application/json' \
  -d '{"email":"ada@acme.com","password":"correct horse battery staple","codeChallenge":"'$CHALLENGE'"}'
curl -X POST localhost:3000/auth/email/verify -H 'content-type: application/json' \
  -d '{"token":"<token of the link>","codeVerifier":"'$VERIFIER'"}'
curl -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"username":"ada@acme.com","password":"correct horse battery staple"}'
curl -X POST localhost:3000/orgs -H 'authorization: Bearer <accessToken>' -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme","domain":"acme.com"}'
```

## The service

`createAuth()` with every feature. The OAuth providers come from the environment; the tests give a fake provider instead.

```ts file="<root>/../examples/saas-auth/src/auth.ts"
```

## The database

One SQLite connection serves every request. Its statements are synchronous: they never interleave with another request. A transaction of `@dotpress/auth` spans awaits instead: while it is open, the statements of the other requests wait, and nested transactions use savepoints.

```ts file="<root>/../examples/saas-auth/src/db/database.ts"
```

The data provider, in `src/db/provider.ts`, maps each method to one query, or a few in `db.atomic()`. The methods that must be atomic rely on SQL: a UNIQUE constraint refuses a second passkey or identity with the same key, and `UPDATE … WHERE <still valid>`, checked by its count of changed rows, lets one of two parallel calls win:

```ts
// tokens.consume(): of two parallel consumptions, one updates the row.
const row = db.get<TokenRow>(
  `UPDATE verification_tokens SET consumed_at = ?
   WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL
     AND expires_at > ? AND attempts < max_attempts
   RETURNING *`,
  iso(query.at), query.tokenHash, query.purpose, iso(query.at)
)
```

Its test runs the conformance suite on a fresh in-memory database, with real users for the foreign keys:

```ts file="<root>/../examples/saas-auth/test/conformance.test.ts"
```

## SSO per organization

Each organization may have one connection, whose id is the id of the organization. `findConnection` loads it at each login, `discover` routes the addresses of its domain, and `resolveUser` decides who logs in:

```ts file="<root>/../examples/saas-auth/src/sso.ts"
```

An organization speaks for the domain it proved only. `POST /orgs` stores the domain unverified, and answers the TXT record to publish (`_dotpress-challenge.<domain>`); `POST /orgs/:orgId/domain/verify` reads it with `resolveTxt()` of `node:dns/promises`. Until then, `discover` does not route the domain, `PUT /orgs/:orgId/sso` answers `403 DOMAIN_NOT_VERIFIED`, and `resolveUser` refuses every login. The domains of public mailbox providers are refused. `resolveUser` also refuses an address the IdP did not verify: `email_verified` of OpenID Connect, or `trustEmail` of the connection, for a SAML IdP and for an OpenID Connect IdP that sends no `email_verified` claim. An existing account of the domain that never verified its address joins the organization at the SSO login, and `@dotpress/auth` claims it: the password, sessions, passkeys, linked accounts and second factors set before are removed.

`PUT /orgs/:orgId/sso` checks the connection as `createSso()` does, and the SAML certificates, before storing it; the client secret is encrypted with `AUTH_SECRET_KEY` (`src/secret-cipher.ts`, AES-256-GCM bound to the organization). A client secret that no longer opens (its key left `AUTH_SECRET_KEY`) makes the connection unavailable, with an error in the log: no SSO login, no enforcement, until an owner sets it again; the other logins of the domain go on. `enforced: true` is refused (`409 SSO_NOT_TESTED`) until an owner logged in with the current connection: a broken connection would lock the whole domain out. Enforcing a connection ends the sessions the addresses of the domain opened another way (password, magic link, passkey, social login), refresh tokens included. When an enforced connection breaks anyway, `npm run cli -- sso:unenforce <orgId>`, run on the server, lifts the enforcement (`unenforceSso()` of `src/db/maintenance.ts`, recorded in the audit log).

The issuer of an OpenID Connect connection comes from the owners: the requests to the IdPs go through `createSafeFetch()`, which allows https only, to hosts whose every address is public, without redirects, within a timeout and a size limit. It resolves the host once, and connects to the address it checked (a `lookup` of `node:https` answering it): a DNS answer that changes in between (DNS rebinding) cannot reach the private networks, and TLS still checks the certificate of the host name:

```ts file="<root>/../examples/saas-auth/src/safe-fetch.ts"
```

The tests play the identity providers: `createFakeOidcProvider()` of `@dotpress/auth/testing` for OpenID Connect, and a SAML IdP in memory (`test/support/fake-saml-idp.ts`) that signs its responses with `xml-crypto`.

## The routes

The organizations are reachable by their members only: the others get `404`, so that their existence is not revealed. A user owns 5 organizations at most. Members join by invitation: `POST /orgs/:orgId/invitations` answers `202` whether the address has an account or not (20 invitations per owner per day), and the invited address accepts with the token of its email (`POST /invitations/accept`). Deleting a project asks a recent login (`requireRecentAuth()`), changing the SSO connection a recent second factor (`requireMfa()`): the [step-up](/auth/step-up) satisfies both without a new login. The impersonation records the request that started it (`meta`).

```ts file="<root>/../examples/saas-auth/src/routes.ts"
```

## Before production

- Give the keys from the secrets of your platform, and replace the console provider of the mailer with the one of your email service.
- The rate limit counters and the SAML replay store live in the database: every instance shares them. With another store, keep it [shared](/auth/passwords#a-shared-store). `src/db/maintenance.ts` deletes the expired rows every hour.
- The queries of `src/db/provider.ts` are SQLite SQL: on PostgreSQL, port `json_each()`, `IS ?` and `rowid`, and give each transaction its own connection of the pool; MySQL also lacks `RETURNING`. Run the conformance suite on the port.
- Go through the [security checklist](/auth/security).

## Learn more

- [Data provider](/auth/data-provider)
- [Enterprise SSO](/auth/sso)
- [MFA](/auth/mfa) and [step-up](/auth/step-up)
- [Passkeys](/auth/passkeys)
- [Social login](/auth/oauth)
- [Sessions and impersonation](/auth/sessions)
