---
'@dotpress/auth': minor
---

Multi-factor authentication and step-up:

- `mfa`: TOTP, codes by email or SMS, recovery codes and trusted devices. A login that needs a second factor answers `{ status: 'mfa_required', challengeToken, factors }`, completed by `POST /auth/mfa/verify`; the session `amr` gets `mfa`. `mfa.required` (`'when_enrolled'`, `'always'`, or a function) and `beforeSession` returning `{ requireMfa: true }` decide who passes one. A verified factor of a type the settings do not offer still counts as enrolled, and so does a stored passkey once `passkeys` is removed from the settings: its user is asked another factor or a recovery code, else refused (`MFA_ENROLLMENT_REQUIRED`).
- Routes `/auth/mfa/send`, `/auth/mfa/verify`, `/auth/mfa/factors*`, `/auth/mfa/recovery-codes`, `/auth/trusted-devices*`, `/auth/step-up` and `/auth/step-up/send`; services `auth.mfa`, `auth.stepUp`, `auth.trustedDevices`.
- The factor and recovery code routes require, from a user with a verified factor or a passkey, a second factor within 10 minutes (`403 MFA_REQUIRED`, `data.maxAgeSeconds: 600`); their services take `mfaVerifiedAt`, and `factors.confirm()` the `sessionId`. The first second factor revokes the other sessions (reason `mfa_enabled`).
- A login challenge accepts exactly `challenge.maxAttempts` tries, also in parallel. The email and SMS codes are stored as an HMAC keyed by their challenge token.
- The email and SMS factors need a verified address (`EMAIL_NOT_VERIFIED`). `mfa.sms.allow(phoneNumber)` (`SmsNumberFilter`) filters the numbers that may be enrolled (`403 PHONE_NUMBER_NOT_ALLOWED`).
- Trusted devices skip the second factor of an enrolled user, never the one asked by `required: 'always'` or `beforeSession`. Their cookie is `SameSite=Lax` (`None` with `refreshTokenSameSite: 'none'`).
- Step-up records the authentication in the session and returns a new token pair with the updated `amr`. The step-up routes and `requireRecentAuth()` refuse impersonation sessions (`IMPERSONATION_FORBIDDEN`).
- `password.changeRequiresMfa` (default `true` with `mfa`, for users with factors or passkeys), cookie setting `trustedDeviceName`, rate limits `rateLimits.mfa.sendCode`, `mfa.verify` (10 failures and 30 attempts per 15 minutes per user, on `/auth/mfa/verify` and `/auth/step-up`: the attempts counter caps parallel guesses), `mfa.enrollIp` (10 per hour per IP) and `mfa.phoneNumber` (3 codes per hour per number: enrollment, login and step-up).
- Optional stores `mfa` and `trustedDevices`, and `tokens.recordFailedAttempt()`, `tokens.update()`; the memory data provider and the conformance suite cover them.
- New route errors `INVALID_MFA_CHALLENGE`, `INVALID_CODE`, `MFA_ENROLLMENT_REQUIRED`, `MFA_FACTOR_NOT_FOUND`, `MFA_FACTOR_LIMIT_REACHED`, `MFA_FACTOR_ALREADY_ENROLLED`, `MFA_FACTOR_NOT_VERIFIED`, `MFA_NOT_ENABLED`, `PHONE_NUMBER_NOT_ALLOWED`; `mfa.*`, `trusted_device.*` and `session.step_up` events; `mfa_code` message.
- `createAuthMessages({ mailer, sms? })` of `@dotpress/auth/messages` sends the emails and the SMS codes, with a default template for each message (`templates.email`, `templates.sms` replace them). `messages.channels` declares the channels of a `messages.send`: `createAuth()` refuses `mfa.sms` without `sms`.
- The codes by email or SMS of the enrollment and the step-up come with a `challengeToken`, sent back with the code.
- `@dotpress/auth/testing` exports `generateTotp()`.
