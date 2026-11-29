---
'@dotpress/auth': major
---

Session changes:

- The `POST /auth/login` response has `status: 'authenticated'`.
- `generateTokensForUser()` returns `sessionId`.
- Access tokens carry `auth_method` and `amr`. Tokens without `auth_time` are rejected.
- Revocation reasons of the events: `revoked` becomes `admin`, `user_not_found` becomes `account_disabled`, and a logout with `scope: 'all'` gives `logout_all`.
- `createMemoryDataProvider()` exposes its data under `tables` (`tables.users`, `tables.refreshTokens`, `tables.sessions`). `users` is now the `users` store of the data provider.
- `verifyAccessToken()` checks the session record when the data provider has a `sessions` store.
