---
'@dotpress/auth': minor
---

Passkeys (WebAuthn):

- `createPasskeys({ rpName, rpId, origins, … })` of `@dotpress/auth/passkeys` (optional peer dependency `@simplewebauthn/server`), passed as `createAuth({ passkeys })`.
- Passwordless login (`POST /auth/passkeys/login/options`, `POST /auth/passkeys/login`), registration (`POST /auth/passkeys/registration/options`, `POST /auth/passkeys/registration`) and management (`GET /auth/passkeys`, `PATCH` and `DELETE /auth/passkeys/:id`); service `auth.passkeys`; route toggles `passkeyLogin` and `passkeys`.
- A passkey with user verification counts as two factors (`amr`: `hwk` or `swk`, `user`, `mfa`). With `mfa`, passkeys are second factors: `POST /auth/mfa/passkey/options`, `method: 'passkey'` on `/auth/mfa/verify`, and step-up with `POST /auth/step-up/passkey/options`. The `mfa_required` answer has `passkey`.
- Optional store `passkeys`, covered by the memory data provider and the conformance suite; rate limit `rateLimits.passkeys.ip`.
- Route errors `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID`, `PASSKEY_ALREADY_REGISTERED`, `PASSKEY_LIMIT_REACHED`, `PASSKEY_NOT_FOUND`, `LAST_LOGIN_METHOD`; events `passkey.registered`, `passkey.removed`, `passkey.counter_invalid`.
- `@dotpress/auth/testing` exports `createVirtualAuthenticator()`.
