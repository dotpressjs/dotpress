---
'@dotpress/auth': minor
---

Sessions:

- Optional `sessions` store of the data provider. It adds the `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId` and `POST /auth/sessions/revoke-others` routes, which refuse impersonation sessions, checks the session on every request, and records revocation reasons. `isSessionRevoked()`, when defined, is checked on every request too.
- `POST /auth/logout` with `scope: 'all'` from an impersonation session answers `403 IMPERSONATION_FORBIDDEN` (`auth.revokeSession()` throws it).
- `auth.sessions`: `list`, `revoke`, `revokeAll`, `markReauthenticated`, `impersonate` and `endImpersonation`.
- `ctx.auth` gains `method`, `amr`, `authTime`, `actor` and `session`.
- New settings: `session.resolve`, `session.touchInterval`, `session.revokeOthersRequiresRecentAuth`, `claims` and `beforeSession`.
- Account status: `status` from `findUserIdentifiers()`, or `users.findAccount()`. It answers `403 ACCOUNT_SUSPENDED` or `403 ACCOUNT_DISABLED` after a valid password.
- New guards: `requireRecentAuth` (which refuses impersonation sessions), `requireMfa`, `requireAuthMethod` and `forbidImpersonation`.
- With `mode: 'cookie'`, `POST /auth/login` refuses an untrusted origin with `403 CROSS_ORIGIN_REQUEST` (login CSRF).
