# Email verification and change

## Verification

`emailVerification` sends a link at sign-up, and adds two routes. It needs [messages and links](./messages), and the `users` (`findAccount`, `findByEmail`, `markEmailVerified`) and `tokens` [stores](./data-provider#the-stores).

```ts
emailVerification: {
  required: true, // default false
  ttl: '24h', // lifetime of the links
  autoLogin: false, // start a session once verified
},
```

| Route | Body | Answer |
| --- | --- | --- |
| `POST /auth/email/verify` | `{ token, mode? }` | `200 { status: 'verified' }`, plus the tokens with `autoLogin` |
| `POST /auth/email/resend` | `{ email, redirectTo? }` | `202 { status: 'accepted' }`, always |

- `users.markEmailVerified(userId, at)` marks the address verified, and activates an `unverified` account: run the activation of your app there, in the transaction of the step.
- A link is used once. A new link invalidates the previous ones. A link of a previous address does not verify the current one.
- `/auth/email/resend` sends a link to unverified addresses only, and answers the same for every address: `3` requests per hour per address and `10` per IP address (`rateLimits.emailRequests`).
- An unknown, expired or used link answers `400 INVALID_TOKEN`; `10` checks per 15 minutes per IP address (`rateLimits.tokenChecks`).

With `required: true`, a password login of an account whose status is `unverified` answers `403 EMAIL_NOT_VERIFIED`, after a valid password only: the state of an account is never revealed to who does not know its password. The links sent by email prove the address: they are not blocked.

The status comes from `users.findAccount()`, or from the `status` returned by `findUserIdentifiers()`. An account created by `users.create()` with `emailVerified: false` has the status `unverified`.

## Email change

`emailChange` lets a user change their address, confirmed by a link sent to the new one. It needs [messages and links](./messages), and the `users` (`findAccount`, `findByEmail`, `setEmail`) and `tokens` stores.

```ts
emailChange: { ttl: '1h', notifyOldAddress: true, revokeSessions: true },
```

| Route | Body | Answer |
| --- | --- | --- |
| `POST /auth/email/change` (authenticated) | `{ newEmail, currentPassword?, redirectTo? }` | `202 { status: 'accepted' }` |
| `POST /auth/email/change/confirm` | `{ token }` | `200 { status: 'email_changed' }` |

- The request needs the current password, or an authentication of less than 10 minutes (`403 REAUTHENTICATION_REQUIRED`). A wrong password answers `401 INVALID_PASSWORD`, counted by `rateLimits.stepUp`. Impersonation sessions are refused.
- Nothing is sent when another account uses the new address; the answer is the same.
- The confirmation calls `users.setEmail(userId, email)`, which sets the verified address and returns `'taken'` when another account took it meanwhile (a unique constraint): `409 EMAIL_TAKEN`.
- Every session of the user is revoked (`email_changed`), and the old address receives `email_changed`.
- `503 PROVIDER_UNAVAILABLE` when the link cannot be sent.

## Services

`auth.emailVerification.resend({ email })`, `auth.emailVerification.verify({ token })`, `auth.emailChange.request({ userId, newEmail })` and `auth.emailChange.confirm({ token })` do the same outside the routes. `emailChange.request()` does not check the password: the caller does.
