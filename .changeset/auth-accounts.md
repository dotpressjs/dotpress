---
'@dotpress/auth': minor
---

Account features, each off unless set:

- `signUp`: `POST /auth/sign-up`. Without `autoLogin`, same answer for new and existing addresses. `autoLogin` defaults to `true` without `emailVerification` and to `false` with it; with it, the answer tells whether an address has an account. Accepts extra fields (`schema`) and `signUpRejected()` from `users.create()`, and a PKCE `codeChallenge` that binds the verification link to the browser.
- `emailVerification`: `POST /auth/email/verify` (`codeVerifier` or `password`) and `/auth/email/resend`. `required: true` rejects password logins of unverified accounts with `403 EMAIL_NOT_VERIFIED`. The verification revokes the sessions opened before it (reason `email_verified`), and invalidates the pending email changes, handoff codes and MFA challenges. A link opened without the verifier of the sign-up nor the password claims an account with a password (see below), and answers `passwordRemoved: true`; a wrong password answers `401 INVALID_PASSWORD`, a verifier that does not match `400 INVALID_CODE_VERIFIER`, and the link stays valid.
- `passwordReset`: `POST /auth/password/forgot` and `/auth/password/reset`. A reset link is bound to the address it was sent to. A reset of an unverified account claims it before setting the new password.
- `emailChange`: `POST /auth/email/change` and `/auth/email/change/confirm`, confirmed in a session of the user who asked it (a link of another account answers `400 INVALID_TOKEN`). With `notifyOldAddress`, the current address receives `email_change_requested` at the request and `email_changed` at the confirmation. An address of an enforced SSO domain, current or new, answers `403 SSO_REQUIRED`. With `mfa`, a user with a second factor needs one within 10 minutes (`403 MFA_REQUIRED`); the confirmation revokes the trusted devices.
- An unverified account proven by its owner (magic link, verification link without the verifier nor the password, password reset, provider) is claimed: its password, passkeys, linked identities, second factors, recovery codes, trusted devices and sessions are removed, its pending links invalidated, and the address receives an `account_claimed` message when something was removed. The features that claim need the matching methods of the stores the data provider defines (`passkeys.list`, `passkeys.delete`, `identities.listByUser`, `identities.delete`, `mfa.listFactors`, `mfa.deleteFactor`, `mfa.deleteRecoveryCodes`, `trustedDevices.revokeAll`); `emailVerification`, `passwordReset` and `magicLink` also need `users.setPasswordHash()` and `users.markEmailVerified()`.
- `POST /auth/password/change` and `auth.passwords.change()`, with `users.setPasswordHash()`.
- A password change or reset, and a confirmed email change, invalidate every pending link and challenge of the user. Revoking every session of a user, or one of them (`DELETE /auth/sessions/:sessionId`, a refresh token reuse), invalidates its pending email changes, handoff codes and MFA challenges.
- The requests that answer the same for every address (forgotten password, verification resend, magic link) take, for an unknown address, the running average time of the known ones.
- With `mode: 'cookie'`, the routes that open a session refuse an untrusted origin with `403 CROSS_ORIGIN_REQUEST` (login CSRF).

Supporting settings and stores:

- `messages`, `links` and `redirects` settings. Messages are delivered after the step, or inside its transaction (`timing: 'in_transaction'`).
- `users` store methods: `findByEmail`, `create`, `markEmailVerified`, `setPasswordHash`, `setEmail`.
- `tokens` store for single-use link tokens; `tokens.invalidate()` is needed by `emailVerification`, `passwordReset`, `emailChange` and `magicLink`.
- `rateLimits` groups `signUp` (`ip`, and `email`: 3 per hour per address), `emailRequests`, `tokenChecks` and `stepUp`.
- New route errors and events; session revocation reasons `email_verified` and `account_claimed`; message and mail template `account_claimed`.

Services are typed by the options of `createAuth()`: `auth.signUp`, `auth.emailVerification`, `auth.passwordReset` and `auth.emailChange`.

Testing and integrations:

- `@dotpress/auth/messages`: `createAuthMessages({ mailer })` sends the messages with `@dotpress/mailer`, with default templates.
- `@dotpress/auth/testing`: `createMessageOutbox()`; the memory data provider implements the new stores.
- `describeDataProvider()` checks the `users` and `tokens` stores.
