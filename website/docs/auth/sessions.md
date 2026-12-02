# Sessions and tokens

A session starts at login, and lives as long as its refresh tokens are renewed. This page covers the tokens, the lifetimes, the logout and the revocation of sessions.

## Access tokens

Access tokens are JWTs following [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068), signed with RS256:

- the header has `typ: at+jwt`, so that another JWT signed with the same key (an ID token) is not accepted as an access token;
- the claims are `iss`, `aud`, `sub`, `jti`, `iat`, `exp` and `auth_time`, plus `sid` (the session), `client_id` (the client, with the [`clients` setting](./clients)), `auth_method` and `amr` (how the session started, see [Session claims](#session-claims)) and `act` (the actor of an [impersonation](#impersonation));
- the type, issuer, audience and client are checked on every request.

They are valid **15 minutes** (`accessTokenTTL: '15m'`). A short lifetime limits the use of a leaked token, and of the tokens of a revoked session (see [Revocation](#revocation)).

The username is not written in the token: it is often an email address, and a JWT is only encoded, readable by anyone who holds it, in logs and browsers. `sub` identifies the user, and `ctx.user` holds the profile. `usernameClaim: true` writes it if you need it.

## Refresh token rotation

A refresh token is a random 128-byte value. Each refresh returns a new one and invalidates the previous one: **a refresh token is used once**.

When a used refresh token comes back, it was probably stolen: the attacker and the legitimate client both hold it. The whole session is revoked, including the tokens the attacker obtained, `onRefreshTokenReuse` is called, and the request gets `401 INVALID_REFRESH_TOKEN`.

```ts
createAuth({
  // …
  onRefreshTokenReuse: ({ userId, sessionId, accessTokenId }) => {
    securityLog.warn({ userId, sessionId: sessionId }, 'Refresh token reused: session revoked')
  },
})
```

Within 10 seconds after its first use (`refreshTokenReuseInterval`), a token presented again gets a new pair in the same session, like with Auth0 or Okta: concurrent refreshes from several tabs, and retries after a lost response, keep working. The interval is counted from the first use, and is not extended by later presentations: after it, the whole session is revoked, including the pairs issued within the interval. `refreshTokenReuseInterval: 0` disables it.

:::warning
Within the interval, a reuse is not detected: a stolen refresh token presented in time forks a second chain of tokens in the same session, and nothing is reported. Keep the interval short, a few seconds, just enough for the parallel refreshes of your clients.
:::

## Session lifetimes

A session ends after one of two timeouts, numbers of seconds or [durations](/concepts/options#durations) like `'14d'`:

| Setting | Default | The session ends… |
| --- | --- | --- |
| `session.idleTimeout` | 14 days | when it is not refreshed during this delay |
| `session.absoluteTimeout` | none | this delay after login, even when it is active |

```ts
session: { idleTimeout: '30d' } // consumer app: never logged out while active
session: { idleTimeout: '1d', absoluteTimeout: '1d' } // backoffice: log in every day
session: { idleTimeout: '7d', absoluteTimeout: '28d' } // log in every 4 weeks
```

With an absolute timeout, no token or cookie outlives the session, and the responses return `sessionExpiresAt`, so that the client can warn the user. The session starts at login (the `auth_time` claim): adding an absolute timeout also ends the sessions opened before, once they are older than it. An ended session makes `/auth/refresh` answer `401 EXPIRED_REFRESH_TOKEN`: the user logs in again.

:::tip
Applications with privileged users (backoffices, admin consoles) should have an absolute timeout: a session stolen from an admin then ends within the day. Each [client](./clients#session-lifetimes-per-client) can have its own lifetimes.
:::

### Lifetimes per session

`session.resolve({ userId, clientId, method })` returns the lifetimes of a new session, over the settings and those of the client: for instance a shorter session for admins. It runs once, at the start of the session; its lifetimes are written in the tokens (`sidle`, `sexp`) and kept by every rotation.

```ts
session: {
  resolve: async ({ userId }) =>
    (await isAdmin(userId)) ? { idleTimeout: '1h', absoluteTimeout: '8h' } : {},
}
```

## Session claims

| `ctx.auth` | Claim | Description |
| --- | --- | --- |
| `method` | `auth_method` | `password`, `magic_link`, `passkey`, `oauth`, `sso`, `impersonation`, or `token` (`generateTokensForUser()` without method). |
| `amr` | `amr` | Authentication method references (RFC 8176): `['pwd']` for a password login. |
| `authTime` | `auth_time` | The start of the session. |
| `actor` | `act` | `{ userId }` of the staff member, for an impersonation. |
| `session` | — | The record of the session, with the sessions store. |

`generateTokensForUser({ userId, username?, clientId?, method?, amr?, meta? })` sets them for the sessions started by the app (magic links of its own, SSO); `method` defaults to `token`. It returns the `sessionId`.

`claims({ userId, clientId, method, session })` adds claims of the app to every access token, at login and at each refresh. The claims of Dotpress (`sub`, `sid`, `amr`…) are reserved: returning one throws.

## The sessions store

With the optional `sessions` store of the data provider, each session has a record: its client, method, IP address, user agent, last activity and revocation reason. It adds:

- `GET /auth/sessions`: the active sessions of the user, the current one flagged by `current`;
- `DELETE /auth/sessions/:sessionId`: revokes a session of the user (`404 SESSION_NOT_FOUND` for an unknown session, or one of another user);
- `POST /auth/sessions/revoke-others`: revokes every other session, after an authentication of less than 10 minutes (`403 REAUTHENTICATION_REQUIRED` otherwise; `session.revokeOthersRequiresRecentAuth: false` turns the check off);
- a check of the record on every authenticated request: a revoked session is rejected at once. `lastActiveAt` is written at most once per `session.touchInterval` (5 minutes).

The `/auth/sessions` routes refuse [impersonation](#impersonation) sessions (`403 IMPERSONATION_FORBIDDEN`).

The service exposes the same operations: `auth.sessions.list(userId)`, `revoke(sessionId, reason?)`, `revokeAll(userId, reason?, { exceptSessionId? })` and `markReauthenticated(sessionId, { amr })`. Each revocation records its reason: `logout`, `logout_all`, `user_revoked`, `revoked_others`, `token_reuse`, `account_disabled`, `admin` (the default of `revoke()` and `revokeAll()`), `impersonation_ended`, `password_changed`, `password_reset`, `email_changed`, `email_verified` (sessions opened before the [email verification](./email-verification#verification)), `account_claimed` (an unverified account taken by the owner of its address, see [Magic link](./magic-link#unverified-accounts)), `mfa_enabled` (the other sessions, at the first second factor of a user), or one of the app.

Revoking every session of a user also invalidates its pending email changes, handoff codes and MFA challenges. So does revoking one session (`DELETE /auth/sessions/:sessionId`, a refresh token reuse, `auth.sessions.revoke()`): these tokens do not name their session, so those of every session of the user end. A logout of the current session, and the end of an impersonation, keep them.

`isSessionRevoked`, when defined, is checked on every authenticated request too, with or without a record: sessions started before the store, without record, stay valid, checked by it.

## Impersonation

A support agent acts as a user:

```ts
const tokens = await auth.sessions.impersonate({ actorId: staff.id, userId, absoluteTimeout: '30m' })
// …
await auth.sessions.endImpersonation(tokens.sessionId)
```

The session has `method: 'impersonation'` and the `act: { sub }` claim (`ctx.auth.actor`); its refresh stops after `absoluteTimeout`. `forbidImpersonation` keeps it out of the sensitive routes. It needs the sessions store, and records `session.created` with `actorId`.

## Account status

After a valid password, the login checks the account: `users.findAccount(userId)` of the data provider when defined, else the `status` returned by `findUserIdentifiers()`. A `suspended` account gets `403 ACCOUNT_SUSPENDED`, a `disabled` or unknown one `403 ACCOUNT_DISABLED`; a wrong password still gets `401 INVALID_LOGIN`, so the status is never revealed without the password. `beforeSession({ userId, method, amr, clientId, account, meta })` then rejects a session by returning `{ reject: reason }`: the login answers `403 SESSION_REJECTED` with `data.reason`.

## Logout

`POST /auth/logout` revokes the **current session**: the other devices of the user stay logged in. With `{ "scope": "all" }`, it revokes every session of the user.

- The session is identified by the refresh token (cookie, or `refreshToken` field), or by the access token. An expired access token does not prevent a logout.
- The route is idempotent (RFC 7009): an unknown or missing token still answers `200` and clears the cookies, so that a client can always log out. Only `scope: 'all'` requires a valid access token or an active refresh token, and answers `401` without.
- `scope: 'all'` from an [impersonation](#impersonation) session answers `403 IMPERSONATION_FORBIDDEN`: the support agent ends the impersonation, not the sessions of the user. The session is recognized by its access token, or by the record of its refresh token (sessions store).
- In cookie mode, the refresh token cookie of a cross-origin request gets `403 CROSS_ORIGIN_REQUEST`, as on `/auth/refresh`.

Outside the routes, `auth.revokeSession(refreshToken, { scope })` does the same, and returns `{ userId, sessionId }`, or `undefined` when nothing was revoked; with `scope: 'all'`, it throws `IMPERSONATION_FORBIDDEN` for the refresh token of an impersonation session. To list the sessions of a user and log out one device, see [The sessions store](#the-sessions-store).

## Revoke every session after a password change

:::warning
When a password is changed or reset, revoke every session of the user: a stolen session must not survive the change.
:::

The routes of the auth do it: a [password reset](./password-reset#reset) revokes every session (`passwordReset.revokeSessions`), a [password change](./password-reset#change) every other session, and an [email change](./email-verification#email-change) every session (`emailChange.revokeSessions`). In a route of your own, revoke them yourself:

```ts
await store.users.setPasswordHash(user.id, await auth.passwords.hash(req.body.newPassword))
// A stolen session must not survive a password change.
await auth.revokeUserSessions(user.id)
```

Do the same when an account is disabled.

## Revocation

The access tokens are verified without a database lookup: revoking a session does not invalidate the access tokens already issued.

| Event | Refresh | Access tokens already issued |
| --- | --- | --- |
| Account deleted or disabled (`findUserById` returns `undefined`) | rejected, the session is revoked | rejected at once |
| Logout, `scope: 'all'`, refresh token reuse, `revokeUserTokens()` | rejected | valid until they expire (15 minutes), or rejected at once with `isSessionRevoked` |

### Immediate revocation

Implement the optional `isSessionRevoked(sessionId)` method of the data provider: the access tokens of a revoked session are rejected at once (`SESSION_REVOKED`: the request stays anonymous). It is called on every authenticated request, also with the sessions store: one lookup per request, in a store shared by every instance of the API.

The revoked sessions are already in the refresh tokens table:

```ts
isSessionRevoked: async (sessionId) => {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM refresh_tokens WHERE session_id = $1 AND revoked_at IS NOT NULL LIMIT 1',
    [sessionId]
  )
  return (rowCount ?? 0) > 0 // rowCount: number | null
}
```

For faster lookups, record the revoked sessions in Redis when revoking them, for `accessTokenTTL` only: afterwards, every access token of the session has expired.

```ts
const ACCESS_TOKEN_TTL = 900 // same as accessTokenTTL
const markRevoked = (sessionIds: string[]) =>
  Promise.all(sessionIds.map((id) => redis.set(`revoked-session:${id}`, '1', { EX: ACCESS_TOKEN_TTL })))

const dataProvider: DataProvider = {
  // …
  revokeSessionTokens: async (sessionId) => {
    await db.refreshTokens.revokeSession(sessionId)
    await markRevoked([sessionId])
  },
  revokeUserTokens: async (userId) => {
    const sessionIds = await db.refreshTokens.activeSessionIds(userId)
    await db.refreshTokens.revokeUser(userId)
    await markRevoked(sessionIds)
  },
  isSessionRevoked: async (sessionId) => (await redis.exists(`revoked-session:${sessionId}`)) === 1,
}
```

An error thrown by `isSessionRevoked` fails closed: the request stays anonymous, and a warning is logged. Do not cache the answer in the memory of each instance: a revocation would only be seen by the instance that made it.
