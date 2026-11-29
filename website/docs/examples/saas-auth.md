# SaaS authentication

A multi-tenant API with every feature of `@dotpress/auth`, on Hono, over SQLite through `node:sqlite`, built in Node.js:

- sign-up with email verification, login with the tokens in the body or in `httpOnly` cookies, password reset and change, email change;
- [magic links](/auth/magic-link), bound with PKCE to the device that asked for them;
- [multi-factor authentication](/auth/mfa): authenticator apps, codes by email, recovery codes, trusted devices, and the [step-up](/auth/step-up) of a session;
- [passkeys](/auth/passkeys): a login without password;
- [social login](/auth/oauth) with Google and GitHub, and the [handoff codes](/auth/magic-link#handoff-codes) of the apps;
- [enterprise SSO](/auth/sso) per organization, over OpenID Connect or SAML 2.0, with just-in-time provisioning and enforcement for the domain of the organization;
- impersonation by the administrators, an audit log of every [event](/auth/events), rate limits counted in the database;
- organizations and their projects, reachable by their members only, with `requireMfa()` and `requireRecentAuth()` on the sensitive routes.

The SQL data provider implements every [store](/auth/data-provider#the-stores), `transaction()` and `recordEvent()`, and passes the [conformance suite](/auth/data-provider#conformance).

Source: [`examples/saas-auth`](https://github.com/dotpressjs/dotpress/tree/main/examples/saas-auth).

## Run it

```sh
npx degit dotpressjs/dotpress/examples/saas-auth my-api
cd my-api
npm install
ADMIN_PASSWORD='choose a long passphrase' npm start
```

The database is created in `data/saas-auth.db`. Without `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` and `AUTH_SECRET_KEY`, development keys are used; they are required when `NODE_ENV` is `production`. Google and GitHub sign-in turn on with `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. The README of the example lists every variable, and walks through the flows with `curl`.

The emails, with their links and codes, are printed in the console:

```sh
curl -X POST localhost:3000/auth/sign-up -H 'content-type: application/json' \
  -d '{"email":"ada@acme.com","password":"correct horse battery staple"}'
curl -X POST localhost:3000/auth/email/verify -H 'content-type: application/json' \
  -d '{"token":"<token of the link>"}'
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

The tests play the identity providers: `createFakeOidcProvider()` of `@dotpress/auth/testing` for OpenID Connect, and a SAML IdP in memory (`test/support/fake-saml-idp.ts`) that signs its responses with `xml-crypto`.

## The routes

The organizations are reachable by their members only: the others get `404`, so that their existence is not revealed. Deleting a project asks a recent login (`requireRecentAuth()`), changing the SSO connection a recent second factor (`requireMfa()`): the [step-up](/auth/step-up) satisfies both without a new login.

```ts file="<root>/../examples/saas-auth/src/routes.ts"
```

## Before production

- Give the keys from the secrets of your platform, and replace the console provider of the mailer with the one of your email service.
- The rate limit counters and the SAML replay store live in the database: every instance shares them. With another store, keep it [shared](/auth/passwords#a-shared-store).
- On PostgreSQL or MySQL, give each transaction its own connection of the pool; the queries stay the same, with their placeholders.
- Prove the ownership of an email domain (a DNS record) before trusting it for SSO routing and provisioning, and encrypt the client secrets of the SSO connections.
- Go through the [security checklist](/auth/security).

## Learn more

- [Data provider](/auth/data-provider)
- [Enterprise SSO](/auth/sso)
- [MFA](/auth/mfa) and [step-up](/auth/step-up)
- [Passkeys](/auth/passkeys)
- [Social login](/auth/oauth)
- [Sessions and impersonation](/auth/sessions)
