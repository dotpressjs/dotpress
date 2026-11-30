---
'@dotpress/auth': minor
---

Passkeys (WebAuthn):

- `createPasskeys({ rpName, rpId, origins, … })` of `@dotpress/auth/passkeys` (optional peer dependency `@simplewebauthn/server`), passed as `createAuth({ passkeys })`.
- Passwordless login (`POST /auth/passkeys/login/options`, `POST /auth/passkeys/login`), registration (`POST /auth/passkeys/registration/options`, `POST /auth/passkeys/registration`) and management (`GET /auth/passkeys`, `PATCH` and `DELETE /auth/passkeys/:id`); service `auth.passkeys`; route toggles `passkeyLogin` and `passkeys`. The `userHandle` of a response must be the owner of the passkey.
- A passkey with user verification counts as two factors (`amr`: `hwk` or `swk`, `user`, `mfa`); without it, it is a first factor only, and is not offered as the second factor of its own login. With `mfa`, passkeys are second factors: `POST /auth/mfa/passkey/options`, `method: 'passkey'` on `/auth/mfa/verify`, and step-up with `POST /auth/step-up/passkey/options`. The `mfa_required` answer has `passkey`.
- With `mfa`, the registration and the removal require, from a user with a verified factor or a passkey, a second factor within 10 minutes (`403 MFA_REQUIRED`); the services take `mfaVerifiedAt`. The first passkey of a user without factor revokes the other sessions (`mfa_enabled`). The recovery codes stay while a factor or a passkey remains. The registration, the removal and the rename refuse impersonation sessions (`IMPERSONATION_FORBIDDEN`).
- With `mfa`, the stored passkeys still count as enrolled factors once `passkeys` is removed from the settings (while the data provider keeps its `passkeys` store): their user is asked another factor or a recovery code, else refused with `MFA_ENROLLMENT_REQUIRED`, never let in with one factor.
- Optional store `passkeys`, covered by the memory data provider and the conformance suite; rate limit `rateLimits.passkeys.ip`.
- Route errors `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID`, `PASSKEY_ALREADY_REGISTERED`, `PASSKEY_LIMIT_REACHED`, `PASSKEY_NOT_FOUND`, `LAST_LOGIN_METHOD`; events `passkey.registered`, `passkey.removed`, `passkey.counter_invalid`.
- `@dotpress/auth/testing` exports `createVirtualAuthenticator()`.
