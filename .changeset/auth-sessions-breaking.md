---
'@dotpress/auth': major
---

Session changes:

- The `POST /auth/login` response has `status: 'authenticated'`.
- `generateTokensForUser()` returns `sessionId`.
- Access tokens carry `auth_method` and `amr`. Tokens without `auth_time` are rejected; the refresh of a session of Dotpress 1 sets `auth_time: 0`, so `requireRecentAuth()` asks a new authentication.
- `verifyAccessToken()` checks the session record when the data provider has a `sessions` store, and `isSessionRevoked()` when it is defined.
