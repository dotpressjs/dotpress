---
'@dotpress/auth': major
---

Session changes:

- The `POST /auth/login` response has `status: 'authenticated'`.
- `generateTokensForUser()` returns `sessionId`.
- Access tokens carry `auth_method` and `amr`. Tokens without `auth_time` are rejected.
- `verifyAccessToken()` checks the session record when the data provider has a `sessions` store.
