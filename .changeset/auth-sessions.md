---
'@dotpress/auth': minor
---

Sessions:

- Optional `sessions` store of the data provider. It adds the `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId` and `POST /auth/sessions/revoke-others` routes, checks the session on every request, and records revocation reasons.
- `auth.sessions`: `list`, `revoke`, `revokeAll`, `markReauthenticated`, `impersonate` and `endImpersonation`.
- `ctx.auth` gains `method`, `amr`, `authTime`, `actor` and `session`.
- New settings: `session.resolve`, `session.touchInterval`, `session.revokeOthersRequiresRecentAuth`, `claims` and `beforeSession`.
- Account status: `status` from `findUserIdentifiers()`, or `users.findAccount()`. It answers `403 ACCOUNT_SUSPENDED` or `403 ACCOUNT_DISABLED` after a valid password.
- New guards: `requireRecentAuth`, `requireMfa`, `requireAuthMethod` and `forbidImpersonation`.
