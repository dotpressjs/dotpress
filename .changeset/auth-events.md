---
'@dotpress/auth': minor
---

Events and transactions.

- `onEvent(event)`: each `AuthEvent` after its step, best effort (errors are logged and ignored). Events: `login.succeeded`, `login.failed`, `login.locked`, `password.rehashed`, `session.created`, `session.revoked`, `session.revoked_all`, `session.token_reuse_detected`, with the request (`meta`: IP address, user agent, request ID, client). They never carry a password or a token.
- `DataProvider.recordEvent(event)`, optional: durable records (audit log, outbox), in the transaction of the step.
- `DataProvider.transaction(fn)`, optional: Dotpress runs the steps that write several records (login, refresh token rotation, logout, revocations) through it, with the provider it receives.
