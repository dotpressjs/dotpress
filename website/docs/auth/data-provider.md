# Data provider

`@dotpress/auth` stores nothing itself. A data provider, an object of a few functions, reads your users and stores the refresh tokens in your database, with the library of your choice.

## The methods

| Method | Required | Called |
| --- | --- | --- |
| `findUserIdentifiers(username)` | ✓ | At login: `{ userId, passwordHash, role?, status? }`, or `undefined` for an unknown username. `passwordHash` is `null` for an account without password (SSO). `status` (`active` by default, `unverified`, `suspended`, `disabled`) feeds the [account gate](./sessions#account-status) when `users.findAccount()` is not defined. |
| `findUserById(userId)` | ✓ | On every authenticated request and every refresh: the user, which becomes `ctx.user` |
| `storeRefreshToken(payload)` | ✓ | At login and at each refresh: `{ tokenHash, userId, accessTokenId, sessionId, expiresAt }`. The token itself is never given: only its SHA-256 hash. |
| `findRefreshToken(tokenHash)` | ✓ | At each refresh and logout: `{ userId, accessTokenId, sessionId, expiresAt, isUsed, usedAt, revokedAt }`, or `undefined`. `isUsed` can be derived from `usedAt`. |
| `markRefreshTokenAsUsed(tokenHash, usedAt)` | ✓ | At each refresh |
| `revokeSessionTokens(sessionId)` | ✓ | At logout, and when a stolen refresh token is detected: revokes one session |
| `revokeUserTokens(userId)` | ✓ | At logout of every device, and by `auth.revokeUserSessions(userId)`: revokes every session of the user |
| `isSessionRevoked(sessionId)` | | On every authenticated request, with or without the sessions store: rejects the access tokens of a revoked session at once, see [Revocation](./sessions#revocation) |
| `updatePasswordHash(userId, passwordHash, previousHash)` | | After a successful login, when the hash comes from a legacy hasher or other parameters. A compare-and-set: store the new hash only while the stored one is still `previousHash`, see [Passwords](./passwords#upgrading-the-hashes) |
| `transaction(fn)` | | Runs the steps that write several records in one transaction, with a provider whose every store writes in it; a failed step leaves none of its writes. Without it, each method must be atomic on its own. See [Events](./events#transactions) |
| `recordEvent(event)` | | Stores each [event](./events) in the transaction of its step: audit log, outbox |

`createMemoryDataProvider()` of `@dotpress/auth/testing` implements every method in memory, for tests. `describeDataProvider()` of `@dotpress/auth/conformance` checks your implementation against the real database, in a Vitest file: see [Conformance](#conformance).

:::warning findUserById decides who is logged in
`findUserById()` must return `undefined` for a deleted, disabled or banned account. It is called on every request: the user is logged out at once, and their sessions are revoked at the next refresh.
:::

Return only what the handlers need from `findUserById()`: it becomes `ctx.user`, and is returned as is by `GET /auth/me` and `POST /auth/restore`. Never the password hash, nor any other secret.

## The stores

The features beyond login read and write more: optional stores, objects of the data provider. `createAuth()` names the methods an enabled feature lacks.

| Store | Methods | Used by |
| --- | --- | --- |
| `users` | `findAccount(userId)` | The account gate at login (`active`, `unverified`, `suspended`, `disabled`), the account features |
| | `findByEmail(email)` | Sign-up, email verification, password reset, email change, magic link, social login. The address is trimmed and lowercased. |
| | `create(user, meta)` | [Sign-up](./sign-up), in the transaction of the step. Throws when another account uses the address, whatever its case (unique constraint): of parallel sign-ups with one address, one creates the account. |
| | `markEmailVerified(userId, at)` | [Email verification](./email-verification), [password reset](./password-reset#unverified-accounts), [magic link](./magic-link), the `verified_email` [linking](./oauth#linking), [SSO](./sso): also activates an `unverified` account. A `suspended` or `disabled` account keeps its status. |
| | `setPasswordHash(userId, hash)` | [Password reset and change](./password-reset); `null` removes the password of an unverified account claimed by the owner of its address ([magic link](./magic-link#unverified-accounts), email verification, password reset, `verified_email` linking, SSO); also upgrades the hashes at login without `updatePasswordHash()`, after reading the account again |
| | `setEmail(userId, email)` | [Email change](./email-verification#email-change): `'updated'`, or `'taken'` (unique constraint). A `suspended` or `disabled` account keeps its status. |
| `sessions` | `create`, `find`, `listByUser`, `update`, `revoke`, `revokeByUser` | [Session records](./sessions#the-sessions-store). `update` changes the given fields only; `revoke` and `revokeByUser` are atomic: parallel calls report each session once. |
| `tokens` | `create`, `find`, `consume`, `invalidate` | The links of the [messages](./messages). `invalidate` is needed by the email verification, the password reset, the email change and the magic link. |
| | `recordFailedAttempt(id)`, `update(id, payload)` | The codes of [MFA](./mfa): a wrong code counts an attempt, atomically; a sent code is kept in the payload, as an HMAC keyed by its challenge token |
| `mfa` | `listFactors`, `createFactor`, `verifyFactor`, `setPrimary`, `deleteFactor`, `touchFactor`, `replaceRecoveryCodes`, `useRecoveryCode`, `countRecoveryCodes`, `deleteRecoveryCodes` | [Multi-factor authentication](./mfa) |
| `trustedDevices` | `create`, `findValid`, `list`, `revoke`, `revokeAll` | [Trusted devices](./mfa#trusted-devices), with `mfa.trustedDevices`. `revoke` and `revokeAll` are atomic: parallel calls count each device once. |
| `passkeys` | `list`, `findByCredentialId`, `create`, `updateUsage`, `rename`, `delete` | [Passkeys](./passkeys#the-passkeys-store) |
| `identities` | `find`, `listByUser`, `create`, `update`, `delete` | [Social login](./oauth#the-identities-store), [Enterprise SSO](./sso#the-identities) |

`findAccount()` and `findByEmail()` return `{ userId, email, emailVerified, status, hasPassword, passwordHash }`.

The `tokens` store keeps single-use tokens by their SHA-256 hash:

- `create(token)` stores `{ purpose, tokenHash, userId, identifier, scope, payload, expiresAt, maxAttempts }` and returns `{ id }`. It invalidates the active tokens of the same `purpose`, `userId` and `scope`. Atomic.
- `find({ tokenHash, purpose, at })` returns a valid token (not consumed, not expired, `attempts < maxAttempts`) with its `id`, `attempts` and `createdAt`, without consuming it.
- `consume({ tokenHash, purpose, at })` consumes a valid token and returns it. Atomic: of two parallel consumptions, one wins, with a conditional `UPDATE … WHERE consumed_at IS NULL`.
- `invalidate({ userId, purposes, at })` invalidates the active tokens of a user.

```sql
CREATE TABLE verification_tokens (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  identifier TEXT,
  scope TEXT,
  payload JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

The `mfa` store keeps the factors and the recovery codes:

- A factor is `{ id, userId, type, label, secret, phoneNumber, primary, verifiedAt, createdAt, lastUsedAt, lastUsedStep }`. `secret` is the TOTP secret, encrypted with `secrets.keys`.
- `setPrimary()` and `verifyFactor(id, at, { makePrimary })` leave one primary factor per user.
- `touchFactor(id, { lastUsedAt, lastUsedStep? })` records a use. With `lastUsedStep`, it writes only when the stored step is lower, and returns `false` otherwise: a conditional `UPDATE … WHERE last_used_step IS NULL OR last_used_step < $step` blocks the replay of a TOTP code.
- The recovery codes are stored as keyed hashes. `useRecoveryCode(userId, hashes, at)` marks as used the unused code whose hash is one of `hashes` (one per key), atomically, and returns `{ remaining }`, or `undefined`.

The `trustedDevices` store keeps the devices by the SHA-256 of their token: `findValid({ userId, tokenHash, at })` returns a device neither expired nor revoked.

The `passkeys` store keeps the passkeys by their credential ID, unique: `create()` returns `'taken'` for a credential ID already stored. See [The passkeys store](./passkeys#the-passkeys-store).

The `identities` store keeps the provider accounts by their `provider` and `subject`, unique: `create()` returns `'taken'` for a provider account already linked. See [The identities store](./oauth#the-identities-store).

`describeDataProvider()` checks the stores of the data provider: see [Conformance](#conformance).

## Conformance

`describeDataProvider()` of `@dotpress/auth/conformance` is a Vitest suite of the contract of each store: single use under parallel calls (8 at once), expiry, purpose and attempts of the tokens, invalidation of previous tokens, partial session updates, revocation (`revokeByUser`, `isSessionRevoked` after `sessions.revoke`, trusted devices), unique constraints (addresses whatever their case, credential IDs, identities), the status kept by `markEmailVerified` and `setEmail`, the compare-and-set of `updatePasswordHash`, the scope of `transaction()` over every store, parallel transactions that read then write a token (8 at once: every attempt counted, one consumption wins, none fails), and ordering. Run it against the real database:

```ts
import { describeDataProvider } from '@dotpress/auth/conformance'

describeDataProvider({
  name: 'Prisma provider',
  create: () => createPrismaAuthProvider(prisma),
  reset: () => truncateAuthTables(prisma),
  features: {
    sessions: true,
    tokens: true,
    users: true,
    mfa: true,
    trustedDevices: true,
    passkeys: true,
    identities: true,
  },
  seedUser: (input) => createTestUser(prisma, input),
})
```

| Option | Description |
| --- | --- |
| `create` | The data provider under test. Called before each test. |
| `reset` | Empties the tables of the auth, before each test. |
| `name` | Name of the suite. Defaults to `DataProvider conformance`. |
| `features` | The stores and methods the provider implements: `sessions`, `users`, `tokens`, `mfa`, `trustedDevices`, `passkeys`, `identities`, `transaction`, `recordEvent`, `isSessionRevoked`, `updatePasswordHash`. `true`: their tests run, and a missing store fails. `false`: their tests are skipped. Omitted: they run when the provider defines them, and show as skipped otherwise. |
| `seedUser` | `({ email, status? }) => Promise<{ userId }>`: creates a user row, for the tables with a foreign key to the users, with the given account `status` when there is one. Without it, the suite uses random user IDs. |

## The refresh tokens table

A refresh token is stored by its SHA-256 hash, never in clear. The tokens of a session share a `sessionId`, the session ID:

```sql
CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  access_token_id TEXT NOT NULL,
  session_id TEXT NOT NULL, -- the session
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX refresh_tokens_session_id ON refresh_tokens (session_id);
CREATE INDEX refresh_tokens_user_id ON refresh_tokens (user_id);
```

The dates are instants: on PostgreSQL, store them as `TIMESTAMPTZ`. A `TIMESTAMP` column has no time zone, and drivers like `pg` write dates in the time zone of the process: when the API does not run in UTC, the dates compared with `now()` in SQL are off by its offset. On MySQL, `TIMESTAMP` is stored in UTC.

Expired tokens can be deleted by a scheduled job: `DELETE FROM refresh_tokens WHERE expires_at < now()`.

## An SQL data provider

The data provider of the [Tasks API example](/examples/tasks-api), on SQLite. On PostgreSQL or MySQL, adapt the placeholders and the column types (see the dates above):

```ts file="<root>/../examples/tasks-api/src/features/auth/data-provider.ts"
```

`findUserById()` and `findUserIdentifiers()` come from the users repository of the app: the user table stays yours, with your columns.

The [SaaS authentication example](/examples/saas-auth) has a complete one, also on SQLite: every store, `transaction()` and `recordEvent()`, tested by the [conformance suite](#conformance).

## The type of the user

The type of `ctx.user` is the `AuthUser` interface, which you complete once, with module augmentation:

```ts
declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}
```

`findUserById()` must return this type. See [Protecting routes](./protecting-routes#the-type-of-the-user).

## In tests

A data provider over a `Map` is enough for the tests. The [Auth example](/examples/auth) has one, in `src/store.ts`, used both by the app in development and by the tests.
