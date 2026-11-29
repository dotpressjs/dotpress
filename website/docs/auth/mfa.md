# Multi-factor authentication

`mfa` adds a second step to the logins: a code of an authenticator app (TOTP), a code sent by email or SMS, a [passkey](./passkeys#second-factor), or a recovery code. It needs the `mfa`, `tokens` (with `recordFailedAttempt()` and `update()`) and `sessions` [stores](./data-provider#the-stores), `users.findAccount()`, `secrets.keys` for TOTP and the recovery codes, and [messages](./messages) for email and SMS. With `passkeys`, the passkeys can be its only factor: `totp`, `email` and `sms` are then optional. `createAuth()` throws without one factor at least.

```ts
createAuth({
  // …
  secrets: { keys: [{ id: '2030-01', key: process.env.SECRET_KEY! }] },
  messages: { send }, // emails and SMS: see "Codes by email or SMS"
  mfa: {
    required: 'when_enrolled', // 'always', or ({ userId, account, status }) => boolean
    totp: { issuer: 'Notes' }, // digits: 6, period: 30, window: 1
    email: true, // { ttl: '10m' }
    sms: true, // { ttl: '10m' }
    recoveryCodes: true, // { count: 10 }
    trustedDevices: true, // { ttl: '30d' }, needs the trustedDevices store
    maxFactors: 5,
    challenge: { ttl: '10m', maxAttempts: 5 },
  },
})
```

`required: 'when_enrolled'` asks a second factor to the users who enrolled one. With `'always'` or a function that returns `true`, a user without factor gets a code at the verified address of the account, or `403 MFA_ENROLLMENT_REQUIRED` without one (with `mfa.email` off, or an unverified address). [`beforeSession`](/reference/auth#createauth) can ask it for one login: `return { requireMfa: true }`.

## Login

Every login (password, [magic link, handoff code](./magic-link), [passkey](./passkeys), [social login](./oauth), [SSO](./sso)) that needs a second factor answers `200` without session (the redirect flows redirect with `?challenge=<challengeToken>`):

```json
{
  "status": "mfa_required",
  "challengeToken": "…",
  "expiresAt": "2030-01-01T10:10:00.000Z",
  "factors": [{ "id": "f1", "type": "totp", "label": null, "primary": true }],
  "recoveryCode": true,
  "passkey": false
}
```

| Route | Body | Answer |
| --- | --- | --- |
| `POST /auth/mfa/send` | `{ challengeToken, factorId? }` | `{ factorId, expiresAt }`: a code sent by email or SMS (the primary factor by default). A new code replaces the previous one. 5 per 15 minutes per user (`rateLimits.mfa.sendCode`). |
| `POST /auth/mfa/verify` | `{ challengeToken, method, code?, response?, factorId?, rememberDevice?, mode? }` | The answer of a login. `method`: `totp`, `email`, `sms`, `recovery_code`, or `passkey` with the `response` of the browser. |
| `POST /auth/mfa/passkey/options` | `{ challengeToken }` | `{ options }` for the browser, with `passkeys`: see [Passkeys](./passkeys#second-factor). |

`passkey` is `true` for a user with [passkeys](./passkeys): they count as enrolled factors.

The challenge lives 10 minutes and accepts 5 wrong codes (`400 INVALID_CODE`), then answers `401 INVALID_MFA_CHALLENGE`. The account gate and `beforeSession` run again before the session. Its `amr` gets the method (`otp` for TOTP and the recovery codes, `email`, `sms`, `hwk` or `swk` for a passkey) and `mfa`: [`requireMfa()`](./protecting-routes) accepts it.

A TOTP code is accepted once, in its period or the adjacent ones (`window: 1`, from 0 to 3). The TOTP secrets are encrypted with `secrets.keys`, the recovery codes stored as keyed hashes: each works once, even with two parallel logins.

## Factors

The routes of the factors require an authentication of less than 10 minutes (`403 REAUTHENTICATION_REQUIRED`, see [step-up](./step-up)), and refuse [impersonations](./sessions#impersonation).

| Route | Body | Answer |
| --- | --- | --- |
| `GET /auth/mfa/factors` | — | The factors, without their secrets: `id`, `type`, `label`, `primary`, `verified`, `phoneNumber` (masked), `createdAt`, `lastUsedAt` |
| `POST /auth/mfa/factors` | `{ type, label?, phoneNumber? }` | `{ factorId, secret, otpauthUri }` for TOTP (show the URI as a QR code), `{ factorId, challengeToken }` for email and SMS (a code sent) |
| `POST /auth/mfa/factors/:id/confirm` | `{ code, challengeToken? }` | `{ status: 'enrolled', recoveryCodes? }`: the first factor gets the recovery codes, shown once |
| `POST /auth/mfa/factors/:id/primary` | — | `{ status: 'primary' }` |
| `DELETE /auth/mfa/factors/:id` | — | `{ status: 'removed' }`: the last factor takes the recovery codes with it |
| `POST /auth/mfa/recovery-codes` | — | `{ recoveryCodes }`: new codes, the previous ones stop working (`409 MFA_NOT_ENABLED` without factor) |

A user has one factor of each type (one per phone number for SMS: `409 MFA_FACTOR_ALREADY_ENROLLED`), and `maxFactors` at most (`409 MFA_FACTOR_LIMIT_REACHED`). A factor not confirmed within 24 hours is ignored. The email factor needs a verified address (`403 EMAIL_NOT_VERIFIED`); phone numbers are E.164 (`+33612345678`).

## Codes by email or SMS

A code sent by email or SMS belongs to a **`challengeToken`**: a random token of 256 bits that the API returns when it sends the code. The client keeps it, and sends it back with the code the user types. The server stores neither the token nor the code, only their hashes: it finds the pending code by the hash of the `challengeToken`, checks that it belongs to the user (and to the factor, or to the session), then compares the code.

| Flow | The code is sent by | Answer | Then |
| --- | --- | --- | --- |
| Login | `POST /auth/mfa/send { challengeToken }` | `{ factorId, expiresAt }` | `POST /auth/mfa/verify { challengeToken, method, code }`, with the `challengeToken` of the `mfa_required` answer |
| Enrollment | `POST /auth/mfa/factors { type: 'sms', phoneNumber }` | `{ factorId, challengeToken }` | `POST /auth/mfa/factors/:id/confirm { code, challengeToken }` |
| [Step-up](./step-up) | `POST /auth/step-up/send { factorId? }` | `{ challengeToken, factorId, expiresAt }` | `POST /auth/step-up { method, code, challengeToken }` |

```ts
// Enrollment of a phone number.
const { factorId, challengeToken } = await post('/auth/mfa/factors', { type: 'sms', phoneNumber: '+33612345678' })
const code = await askUser('The code received by SMS')
await post(`/auth/mfa/factors/${factorId}/confirm`, { code, challengeToken })
```

The `challengeToken` alone opens nothing: the code is still needed, wrong codes are counted (`rateLimits.stepUp.user`, and 5 per login challenge), and a code works once. Sending a new code replaces the previous one. Keep the `challengeToken` in the memory of the page, like the code: no need to store it.

The codes reach the user as `mfa_code` [messages](./messages), with `channel: 'email'` or `channel: 'sms'`. [`createAuthMessages()`](./messages#with-createauthmessages) sends the email codes with the mailer, and the SMS codes with its `sms` sender:

```ts
import { createAuthMessages } from '@dotpress/auth/messages'

createAuth({
  // …
  messages: createAuthMessages({
    mailer,
    sms: { send: ({ to, text }) => smsProvider.send(to, text) }, // Twilio, Telnyx…
  }),
  mfa: { sms: true },
})
```

Without an `sms` sender, `createAuth()` refuses `mfa.sms` at startup.

## Trusted devices

With `trustedDevices` and the `trustedDevices` store, `rememberDevice: true` on `POST /auth/mfa/verify` returns a `trustedDeviceToken` (in body mode), or sets the cookie `cookies.trustedDeviceName` (in cookie mode, sent to the auth routes only). The logins that present it, as `trustedDeviceToken` in the body or the cookie, skip the second factor for 30 days: their `amr` has no `mfa`.

A new or removed factor, and a password change or reset, revoke the devices of the user. `GET /auth/trusted-devices`, `DELETE /auth/trusted-devices/:id` and `DELETE /auth/trusted-devices` list and revoke them.

## Password change

With `mfa`, a user with factors changes the password within 10 minutes of a second factor, at login or by [step-up](./step-up), else `403 MFA_REQUIRED`. `password.changeRequiresMfa: false` turns it off.

## Services

`auth.mfa.challenge.send()`, `auth.mfa.challenge.verify()`, `auth.mfa.factors.list()`, `startEnrollment()`, `confirm()`, `setPrimary()`, `remove()`, `auth.mfa.recoveryCodes.regenerate()` and `auth.trustedDevices` do the same outside the routes, and throw an `AuthError`. A login service (`auth.magicLink.verify()`, `auth.handoff.exchange()`) returns `{ status: 'mfa_required', challenge }`.

## In tests

`generateTotp(secret, at?)` of `@dotpress/auth/testing` computes the code an authenticator app shows, and `createMessageOutbox()` keeps the `mfa_code` messages.

```ts
const { factorId, secret } = await (await post('/auth/mfa/factors', { type: 'totp' })).json()
await post(`/auth/mfa/factors/${factorId}/confirm`, { code: await generateTotp(secret) })
```
