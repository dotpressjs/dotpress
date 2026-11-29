---
'@dotpress/auth': minor
---

Multi-factor authentication and step-up:

- `mfa`: TOTP, codes by email or SMS, recovery codes and trusted devices. A login that needs a second factor answers `{ status: 'mfa_required', challengeToken, factors }`, completed by `POST /auth/mfa/verify`; the session `amr` gets `mfa`. `mfa.required` (`'when_enrolled'`, `'always'`, or a function) and `beforeSession` returning `{ requireMfa: true }` decide who passes one.
- Routes `/auth/mfa/send`, `/auth/mfa/verify`, `/auth/mfa/factors*`, `/auth/mfa/recovery-codes`, `/auth/trusted-devices*`, `/auth/step-up` and `/auth/step-up/send`; services `auth.mfa`, `auth.stepUp`, `auth.trustedDevices`.
- Step-up records the authentication in the session and returns a new token pair with the updated `amr`.
- `password.changeRequiresMfa` (default `true` with `mfa`), cookie setting `trustedDeviceName`, rate limit `rateLimits.mfa.sendCode`.
- Optional stores `mfa` and `trustedDevices`, and `tokens.recordFailedAttempt()`, `tokens.update()`; the memory data provider and the conformance suite cover them.
- New route errors `INVALID_MFA_CHALLENGE`, `INVALID_CODE`, `MFA_ENROLLMENT_REQUIRED`, `MFA_FACTOR_NOT_FOUND`, `MFA_FACTOR_LIMIT_REACHED`, `MFA_FACTOR_ALREADY_ENROLLED`, `MFA_FACTOR_NOT_VERIFIED`, `MFA_NOT_ENABLED`; `mfa.*`, `trusted_device.*` and `session.step_up` events; `mfa_code` message.
- `createAuthMessages({ mailer, sms? })` of `@dotpress/auth/messages` sends the emails and the SMS codes, with a default template for each message (`templates.email`, `templates.sms` replace them). `messages.channels` declares the channels of a `messages.send`: `createAuth()` refuses `mfa.sms` without `sms`.
- The codes by email or SMS of the enrollment and the step-up come with a `challengeToken`, sent back with the code.
- `@dotpress/auth/testing` exports `generateTotp()`.
