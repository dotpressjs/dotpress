---
'@dotpress/auth': minor
---

Account features, each off unless set:

- `signUp`: `POST /auth/sign-up`. Same answer for new and existing addresses. Accepts extra fields (`schema`) and `signUpRejected()` from `users.create()`.
- `emailVerification`: `POST /auth/email/verify` and `/auth/email/resend`. `required: true` rejects password logins of unverified accounts with `403 EMAIL_NOT_VERIFIED`.
- `passwordReset`: `POST /auth/password/forgot` and `/auth/password/reset`.
- `emailChange`: `POST /auth/email/change` and `/auth/email/change/confirm`.
- `POST /auth/password/change` and `auth.passwords.change()`, with `users.setPasswordHash()`.

Supporting settings and stores:

- `messages`, `links` and `redirects` settings. Messages are delivered after the step, or inside its transaction (`timing: 'in_transaction'`).
- `users` store methods: `findByEmail`, `create`, `markEmailVerified`, `setPasswordHash`, `setEmail`.
- `tokens` store for single-use link tokens.
- `rateLimits` groups `signUp`, `emailRequests`, `tokenChecks` and `stepUp`.
- New route errors and events.

Services are typed by the options of `createAuth()`: `auth.signUp`, `auth.emailVerification`, `auth.passwordReset` and `auth.emailChange`.

Testing and integrations:

- `@dotpress/auth/messages`: `createAuthMessages({ mailer })` sends the messages with `@dotpress/mailer`, with default templates.
- `@dotpress/auth/testing`: `createMessageOutbox()`; the memory data provider implements the new stores.
- `describeDataProvider()` checks the `users` and `tokens` stores.
