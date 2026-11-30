# Email verification and change

## Verification

`emailVerification` sends a link at sign-up, and adds two routes. It needs [messages and links](./messages), and the `users` (`findAccount`, `findByEmail`, `markEmailVerified`) and `tokens` (with `invalidate`) [stores](./data-provider#the-stores).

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

- `users.markEmailVerified(userId, at)` marks the address verified, and activates an `unverified` account: run the activation of your app there, in the transaction of the step. A `suspended` or `disabled` account keeps its status.
- A link is used once. A new link invalidates the previous ones. A link of a previous address does not verify the current one.
- The verification revokes the sessions opened before it (reason `email_verified`): they belong to whoever typed the address, not to its proven owner. It also invalidates the pending email changes, handoff codes and MFA challenges of the account.
- `/auth/email/resend` sends a link to unverified addresses only, and answers the same for every address: a request for an unknown or verified address waits for the running average time of the requests that send a link. `3` requests per hour per address and `10` per IP address (`rateLimits.emailRequests`).
- An unknown, expired or used link answers `400 INVALID_TOKEN`; `10` checks per 15 minutes per IP address (`rateLimits.tokenChecks`).
- With `mode: 'cookie'`, `/auth/email/verify` from an untrusted origin answers `403 CROSS_ORIGIN_REQUEST` (see [CSRF](./cookies#protection-against-cross-site-request-forgery)).

With `required: true`, a password login of an account whose status is `unverified` answers `403 EMAIL_NOT_VERIFIED`, after a valid password only: the state of an account is never revealed to who does not know its password. The links sent by email prove the address: they are not blocked.

The status comes from `users.findAccount()`, or from the `status` returned by `findUserIdentifiers()`. An account created by `users.create()` with `emailVerified: false` has the status `unverified`.

## Email change

`emailChange` lets a user change their address, confirmed by a link sent to the new one. It needs [messages and links](./messages), and the `users` (`findAccount`, `findByEmail`, `setEmail`) and `tokens` (with `invalidate`) stores.

```ts
emailChange: { ttl: '1h', notifyOldAddress: true, revokeSessions: true },
```

| Route | Body | Answer |
| --- | --- | --- |
| `POST /auth/email/change` (authenticated) | `{ newEmail, currentPassword?, redirectTo? }` | `202 { status: 'accepted' }` |
| `POST /auth/email/change/confirm` | `{ token }` | `200 { status: 'email_changed' }` |

- The request needs the current password, or an authentication of less than 10 minutes (`403 REAUTHENTICATION_REQUIRED`). A wrong password answers `401 INVALID_PASSWORD`, counted by `rateLimits.stepUp`. Impersonation sessions are refused.
- With `notifyOldAddress` (the default), the current address receives `email_change_requested` at the request, and `email_changed` once it is confirmed.
- Nothing is sent to the new address when another account uses it; the answer is the same.
- The request and the confirmation answer `403 SSO_REQUIRED`, with `data.connectionId`, when the current or the new address belongs to a domain that logs in with its IdP ([SSO enforcement](./sso#discovery-and-enforcement)).
- The confirmation calls `users.setEmail(userId, email)`, which sets the verified address and returns `'taken'` when another account took it meanwhile (a unique constraint): `409 EMAIL_TAKEN`.
- The confirmation revokes every session of the user (`email_changed`, with `revokeSessions`, the default), and invalidates every pending link and challenge of the account. A [password reset link](./password-reset#reset) sent to the old address stops working.
- Revoking every session of the user (a logout of every device, `revoke-others`, an admin) invalidates the pending email changes.
- `503 PROVIDER_UNAVAILABLE` when the link cannot be sent.

## Services

`auth.emailVerification.resend({ email })`, `auth.emailVerification.verify({ token })`, `auth.emailChange.request({ userId, newEmail })` and `auth.emailChange.confirm({ token })` do the same outside the routes. `emailChange.request()` does not check the password: the caller does.
