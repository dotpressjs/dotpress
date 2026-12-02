# @dotpress/auth

## 2.0.0-beta.2

### Major Changes

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`e522cf1`](https://github.com/dotpressjs/dotpress/commit/e522cf1eecf1326f63f0f8a467749f87554b8f47) Thanks [@renoguyon](https://github.com/renoguyon)! - Password hashers and policy. Breaking changes:
  
  - `passwordHashRounds` is replaced by `password.hasher`: `createAuth({ password: { hasher: createBcryptHasher({ rounds: 10 }) } })`. The old option throws with the new name. bcrypt with a cost of 12 stays the default.
  - The password methods of the service move to `auth.passwords`: `auth.passwords.hash()` replaces `auth.hashPassword()`, `auth.passwords.verify()` replaces `auth.verifyPassword()`, `auth.passwords.needsRehash()` replaces `auth.passwordNeedsRehash()`. `auth.rehashPassword()` is removed: the login route upgrades the hashes itself.
  - `generatePasswordHash(password, { rounds })` is replaced by `hashPassword(password, { hasher })`, and `PasswordHashOptions` by `HashPasswordOptions`.
  
  Additions:
  
  - `@dotpress/auth/argon2` (Node.js 24.7 or later): `createArgon2idHasher()`, argon2id of `node:crypto` with the OWASP parameters, PHC strings compatible with the other implementations, and `hashPassword()` with argon2id by default.
  - `password.legacyHashers`: hashers accepted to verify existing hashes only. A successful login hashes the password again with the active hasher when `updatePasswordHash()` is defined, for example to move from bcrypt to argon2id.
  - `password.policy` and `auth.passwords.check(password, { email, username })`: length in characters (8 to 128 by default), no username or email local part, and an optional `isCompromised()` check. `PasswordHasher`, `PasswordCheck` and `PasswordRule` are exported.
  - Passwords are normalized (Unicode NFC) before hashing; hashes of passwords stored without normalization still verify.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`e682400`](https://github.com/dotpressjs/dotpress/commit/e68240007b756b76d24299737f7b335c5c862462) Thanks [@renoguyon](https://github.com/renoguyon)! - `loginThrottle` is replaced by `rateLimits`: `rateLimits: { store, login: { usernameAndIp, username, ip } }`, and `LoginThrottleOptions` by `RateLimitsOptions`. The old option throws with the new name. The defaults do not change: 5 attempts per minute per username and IP address, 100 per hour per username.
  
  - A key takes several windows (`[{ max: 10, window: '1m' }, { max: 100, window: '1d' }]`), all checked.
  - `count: 'failures'` counts the failed logins only, so that successful users never consume the limit; it needs a store with `peek()`.
  - The defaults of `stepUp.user` and `mfa.verify` pair a `failures` limit with an atomic ceiling of attempts: 10 failures and 30 attempts per 15 minutes per user. A `failures` counter is read before the check and written after it, so parallel guesses of a TOTP or recovery code (no challenge of their own) could pass it; the attempts counter caps them.
  - `login.ip` limits one client trying many accounts (off by default).
  - The IP limits always count: requests without client address share the `unknown` counter, and the first one, or the first from a loopback address, logs a warning, and each `429` of such a request logs an error (behind a proxy, give the adapter a `getIp`). A request refused by one limit adds nothing to the other counters.
  - The counter keys include the window: `dotpress:login:username-ip:60:<hash>`.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`bb83c9c`](https://github.com/dotpressjs/dotpress/commit/bb83c9c71c63cf1c5c587fb75b2d92dbbc6cbc46) Thanks [@renoguyon](https://github.com/renoguyon)! - Session changes:
  
  - The `POST /auth/login` response has `status: 'authenticated'`.
  - `generateTokensForUser()` returns `sessionId`.
  - Access tokens carry `auth_method` and `amr`. Tokens without `auth_time` are rejected; the refresh of a session of Dotpress 1 sets `auth_time: 0`, so `requireRecentAuth()` asks a new authentication.
  - `verifyAccessToken()` checks the session record when the data provider has a `sessions` store, and `isSessionRevoked()` when it is defined.

### Minor Changes

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`f6fbb52`](https://github.com/dotpressjs/dotpress/commit/f6fbb52968573c6d153715b539171c7f71e5b9ad) Thanks [@renoguyon](https://github.com/renoguyon)! - Account features, each off unless set:
  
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

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`e704ce0`](https://github.com/dotpressjs/dotpress/commit/e704ce017ea632da668a03b21c87ad8137607cfa) Thanks [@renoguyon](https://github.com/renoguyon)! - `describeDataProvider()` of `@dotpress/auth/conformance` takes `features`, the stores and methods the data provider implements (`true`: required and tested, `false`: skipped), among them `updatePasswordHash`, and `seedUser({ email, status? })`, which creates the users the tables with foreign keys need, with the given account status. Stores left out of `features` are tested when defined, and their tests show as skipped otherwise. The suite runs its races with 8 parallel calls (session revocation, address changes, primary factors, passkey credential IDs, identities, `tokens.create`, trusted device revocation, and 8 parallel transactions that read then write a token: every failed attempt counted, one consumption wins), and checks the expiry, purpose and attempts of `tokens.consume`, partial `sessions.update`, `revokeByUser`, `isSessionRevoked` after `sessions.revoke`, duplicate and case-variant addresses in `users.create`, the status kept by `markEmailVerified` and `setEmail`, the compare-and-set of `updatePasswordHash`, and the transaction binding of every store. The JSDoc of the stores states these rules.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`87313a6`](https://github.com/dotpressjs/dotpress/commit/87313a607c60c17ca6c8e60bcb2d7103415df18e) Thanks [@renoguyon](https://github.com/renoguyon)! - `TOO_MANY_LOGIN_ATTEMPTS` carries `data.retryAfterSeconds`, besides the `Retry-After` header.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`3625ea3`](https://github.com/dotpressjs/dotpress/commit/3625ea3d6f2d2b3c10e11599dd892efbb209d0f6) Thanks [@renoguyon](https://github.com/renoguyon)! - Events and transactions.
  
  - `onEvent(event)`: each `AuthEvent` after its step, best effort (errors are logged and ignored). Events: `login.succeeded`, `login.failed`, `login.locked`, `password.rehashed`, `session.created`, `session.revoked`, `session.revoked_all`, `session.token_reuse_detected`, with the request (`meta`: IP address, user agent, request ID, client). They never carry a password or a token.
  - `DataProvider.recordEvent(event)`, optional: durable records (audit log, outbox), in the transaction of the step.
  - `DataProvider.transaction(fn)`, optional: Dotpress runs the steps that write several records (login, refresh token rotation, logout, revocations) through it, with the provider it receives.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`c10af5e`](https://github.com/dotpressjs/dotpress/commit/c10af5e31c0852063d6aeba06d3eed35260054bb) Thanks [@renoguyon](https://github.com/renoguyon)! - Magic link and handoff codes:
  
  - `magicLink`: `POST /auth/magic-link` (same answer for every address) and `POST /auth/magic-link/verify`. The link logs in once, verifies the address, and can be bound to the requesting device with PKCE (`codeChallenge`, `codeVerifier`), chosen by the client. With `magicLink.signUp`, unknown addresses get an account when the link is used, unless `signUp.mode` is `'closed'` (`SIGN_UP_DISABLED`). Needs `users.setPasswordHash()`, `tokens.invalidate()`, and the methods of the claim in the other stores the data provider defines.
  - A link used on an unverified account claims it: its password, passkeys, linked identities, second factors, recovery codes and trusted devices are removed, its sessions are revoked (reason `account_claimed`), its pending links are invalidated, and the address receives `account_claimed` when something was removed.
  - `handoff`: `POST /auth/token` exchanges the one-time codes of `auth.handoff.issue()` for a session, bound to PKCE by default (`handoff.pkce`).
  - New route errors `INVALID_CODE_VERIFIER` and `CODE_CHALLENGE_REQUIRED`, event `magic_link.requested`, message and mail template `magic_link`.
  - A password change or reset, and a confirmed email change, invalidate the pending magic links and handoff codes of the account.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`1914906`](https://github.com/dotpressjs/dotpress/commit/19149065965962e30af9d89d1dda0b72c8e5e64c) Thanks [@renoguyon](https://github.com/renoguyon)! - Multi-factor authentication and step-up:
  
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

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`a8b3496`](https://github.com/dotpressjs/dotpress/commit/a8b3496dcb5e353af62476a53a101f2d9935767a) Thanks [@renoguyon](https://github.com/renoguyon)! - OAuth social login and linked identities:
  
  - `createOAuth({ providers, redirectBaseUrl, signUp?, linking?, storeTokens? })` of `@dotpress/auth/oauth` (optional peer dependency `oauth4webapi`), passed as `createAuth({ oauth })`; it needs `secrets`, `redirects` and `rateLimits` (its store keeps the used states: `rateLimits: false` is refused). Providers: `createGoogleProvider`, `createGitHubProvider`, `createMicrosoftProvider`, `createAppleProvider`, `createOidcProvider`, and `createOAuth2Provider` with a profile mapper.
  - Routes `GET /auth/oauth/:provider/start`, `GET` (and `POST` for form_post providers) `/auth/oauth/:provider/callback`, `POST /auth/oauth/:provider/link`, `GET /auth/identities`, `DELETE /auth/identities/:id`; service `auth.oauth`; route toggles `oauth` and `identities`. The callback ends on `redirectTo` with the auth cookies, a handoff `code`, a second factor `challenge`, or an `error` code.
  - The start route checks the PKCE `codeChallenge` of `mode=body` (`400 CODE_CHALLENGE_REQUIRED` with `handoff.pkce: 'required'`). The state lives in the `__Host-dotpress_oauth_state` cookie (`dotpress_oauth_state` without secure cookies) on `Path=/`, and is used once.
  - A link carries the session that started it (`auth.oauth.start({ linkUserId, linkSessionId })`, given together): its callback answers `SESSION_REVOKED` once that session is revoked, ended or of another user (sessions store or `isSessionRevoked()`).
  - Logins find the linked identity, link the account of a verified address (`linking: 'verified_email'`, which claims an unverified account: password, sessions (`account_claimed`), passkeys, linked identities, second factors, recovery codes and trusted devices removed, and the `account_claimed` message sent with `messages`; needs `users.setPasswordHash()`, `users.markEmailVerified()`, and the delete methods of the optional stores the data provider has) or answer `ACCOUNT_LINK_REQUIRED`, and sign up new users (`signUp`). An address of an enforced SSO domain answers `SSO_REQUIRED` before anything is linked or created. Sessions get `method: 'oauth'` and `amr: ['fed']`.
  - With `storeTokens`, `auth.oauth.identities.tokens({ userId, identityId })` returns the decrypted provider tokens. The encrypted values are bound to their identity.
  - Optional store `identities`, covered by the memory data provider and the conformance suite; rate limits `rateLimits.oauth.ip` and `rateLimits.oauth.callbackIp` (the callbacks without a valid state only, so that clients sharing an address never block a valid flow).
  - Route errors `OAUTH_STATE_INVALID`, `OAUTH_FAILED`, `OAUTH_EMAIL_NOT_VERIFIED`, `ACCOUNT_LINK_REQUIRED`, `IDENTITY_ALREADY_LINKED`, `IDENTITY_NOT_FOUND`; events `identity.linked`, `identity.unlinked`, and `provider` on `user.signed_up`. `LAST_LOGIN_METHOD` counts the identities.
  - `@dotpress/auth/testing` exports `createFakeOidcProvider()`.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`c77ccf3`](https://github.com/dotpressjs/dotpress/commit/c77ccf31b637505a491b573e3fa22ad96ee2772c) Thanks [@renoguyon](https://github.com/renoguyon)! - Passkeys (WebAuthn):
  
  - `createPasskeys({ rpName, rpId, origins, … })` of `@dotpress/auth/passkeys` (optional peer dependency `@simplewebauthn/server`), passed as `createAuth({ passkeys })`.
  - Passwordless login (`POST /auth/passkeys/login/options`, `POST /auth/passkeys/login`), registration (`POST /auth/passkeys/registration/options`, `POST /auth/passkeys/registration`) and management (`GET /auth/passkeys`, `PATCH` and `DELETE /auth/passkeys/:id`); service `auth.passkeys`; route toggles `passkeyLogin` and `passkeys`. The `userHandle` of a response must be the owner of the passkey.
  - A passkey with user verification counts as two factors (`amr`: `hwk` or `swk`, `user`, `mfa`); without it, it is a first factor only, and is not offered as the second factor of its own login. With `mfa`, passkeys are second factors: `POST /auth/mfa/passkey/options`, `method: 'passkey'` on `/auth/mfa/verify`, and step-up with `POST /auth/step-up/passkey/options`. The `mfa_required` answer has `passkey`.
  - With `mfa`, the registration and the removal require, from a user with a verified factor or a passkey, a second factor within 10 minutes (`403 MFA_REQUIRED`); the services take `mfaVerifiedAt`. The first passkey of a user without factor revokes the other sessions (`mfa_enabled`). The recovery codes stay while a factor or a passkey remains. The registration, the removal and the rename refuse impersonation sessions (`IMPERSONATION_FORBIDDEN`).
  - With `mfa`, the stored passkeys still count as enrolled factors once `passkeys` is removed from the settings (while the data provider keeps its `passkeys` store): their user is asked another factor or a recovery code, else refused with `MFA_ENROLLMENT_REQUIRED`, never let in with one factor.
  - Optional store `passkeys`, covered by the memory data provider and the conformance suite; rate limit `rateLimits.passkeys.ip`.
  - Route errors `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID`, `PASSKEY_ALREADY_REGISTERED`, `PASSKEY_LIMIT_REACHED`, `PASSKEY_NOT_FOUND`, `LAST_LOGIN_METHOD`; events `passkey.registered`, `passkey.removed`, `passkey.counter_invalid`.
  - `@dotpress/auth/testing` exports `createVirtualAuthenticator()`.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`51be279`](https://github.com/dotpressjs/dotpress/commit/51be279e186b0d79c22be9f6343deb5c1aef0f9e) Thanks [@renoguyon](https://github.com/renoguyon)! - `authPlugin({ routes })` turns the authentication routes off one by one, to replace some of them with routes of the app: `routes: { login: false }` keeps `/refresh`, `/me`, `/restore` and `/logout`. `true` (default) and `false` work as before. The route names are typed by `AuthRouteName`.
  
  `createAuth()` checks at startup that the data provider implements the methods the service calls, and names the missing ones.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`e682400`](https://github.com/dotpressjs/dotpress/commit/e68240007b756b76d24299737f7b335c5c862462) Thanks [@renoguyon](https://github.com/renoguyon)! - `secrets` setting: `secrets: { keys: [{ id, key }] }`, 32-byte keys in base64 with rotation (the first key encrypts, every key decrypts). It protects the secrets that the features store (TOTP secrets, recovery codes, provider tokens, state cookies). Each sealed value is bound to its context (AES-GCM additional data): copied to another row or purpose, it does not decrypt. Sealed values are tagged `v2` (`v2.<keyId>.<iv>.<ciphertext>`): a value of another format, such as a `v1` value sealed without context by a pre-release build, does not open (`undefined`), and is handled like a missing one (enroll the factor or link the provider again). `RequestMeta` type, the request of an event.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`bb83c9c`](https://github.com/dotpressjs/dotpress/commit/bb83c9c71c63cf1c5c587fb75b2d92dbbc6cbc46) Thanks [@renoguyon](https://github.com/renoguyon)! - Sessions:
  
  - Optional `sessions` store of the data provider. It adds the `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId` and `POST /auth/sessions/revoke-others` routes, which refuse impersonation sessions, checks the session on every request, and records revocation reasons. `isSessionRevoked()`, when defined, is checked on every request too.
  - `POST /auth/logout` with `scope: 'all'` from an impersonation session answers `403 IMPERSONATION_FORBIDDEN` (`auth.revokeSession()` throws it).
  - `auth.sessions`: `list`, `revoke`, `revokeAll`, `markReauthenticated`, `impersonate` and `endImpersonation`.
  - `ctx.auth` gains `method`, `amr`, `authTime`, `actor` and `session`.
  - New settings: `session.resolve`, `session.touchInterval`, `session.revokeOthersRequiresRecentAuth`, `claims` and `beforeSession`.
  - Account status: `status` from `findUserIdentifiers()`, or `users.findAccount()`. It answers `403 ACCOUNT_SUSPENDED` or `403 ACCOUNT_DISABLED` after a valid password.
  - New guards: `requireRecentAuth` (which refuses impersonation sessions), `requireMfa`, `requireAuthMethod` and `forbidImpersonation`.
  - With `mode: 'cookie'`, `POST /auth/login` refuses an untrusted origin with `403 CROSS_ORIGIN_REQUEST` (login CSRF).

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`43d29d3`](https://github.com/dotpressjs/dotpress/commit/43d29d36c0d597a0636da7bd4218d61357985cef) Thanks [@renoguyon](https://github.com/renoguyon)! - Enterprise single sign-on (OIDC and SAML), multi-tenant:
  
  - `createSso({ connections | findConnection, discover?, resolveUser, baseUrl, trustIdpMfa?, replayStore?, protocols?, fetch? })` of `@dotpress/auth/sso` (optional peer dependency `oauth4webapi`), passed as `createAuth({ sso })`; it needs `secrets`, `redirects`, `rateLimits` (its store keeps the used states: `rateLimits: false` is refused), `users.setPasswordHash()`, `users.markEmailVerified()`, and the delete methods of the optional stores the data provider has (the claim of an account). OIDC connections verify the ID token signature against the JWKS of the issuer; `emailVerified` comes from `email_verified`, or from an absent claim with the connection field `trustEmail` (default `false`, for IdPs that verify the addresses without sending the claim). The requests to the IdPs follow no redirect, time out after 5 seconds, read 256 KiB at most and need an `https` `jwks_uri`; discovery and JWKS are cached 1 hour, for 100 issuers at most. With issuers entered by the tenants, give `createSso()` a `fetch` restricted to public addresses.
  - `createSamlProtocol()` of `@dotpress/auth/saml` (Node.js only, optional peer dependency `@node-saml/node-saml`) adds SAML connections: AuthnRequest (HTTP-Redirect), Assertion Consumer Service (HTTP-POST), signature with several IdP certificates (signature and digest of SHA-256 or stronger), audience, recipient, `InResponseTo`, validity with clock skew, single use of the assertions, IdP-initiated responses per connection, service provider metadata. Transient `NameID`s are refused. The connection field `trustEmail` (default `false`) marks the addresses of the IdP as verified. `createSso()` requires `replayStore` with SAML.
  - Routes `POST /auth/sso/discover`, `GET /auth/sso/:connectionId/start`, `GET /auth/sso/:connectionId/oidc/callback`, `POST /auth/sso/:connectionId/saml/acs`, `GET /auth/sso/:connectionId/saml/metadata`; service `auth.sso`; route toggles `ssoDiscover` and `sso`. The start route checks the PKCE `codeChallenge` of `mode=body` (`CODE_CHALLENGE_REQUIRED`). The state lives in the `__Host-dotpress_sso_state` cookie (`dotpress_sso_state` without secure cookies) on `Path=/`, and is used once.
  - `resolveUser` maps the IdP account to a user (just-in-time provisioning, memberships); `ssoRejected(reason)` rejects the login with `SSO_REJECTED`. An unverified account returned without this identity is claimed: its password, sessions (`account_claimed`), passkeys, linked identities, second factors, recovery codes and trusted devices are removed, and its owner gets the `account_claimed` message (with `messages`). The identity is stored with the provider `sso:<connectionId>`. Sessions get `method: 'sso'` and `amr: ['fed']`, plus `mfa` with `trustIdpMfa` when the IdP reports it.
  - `discover` returning `enforced: true` blocks the other logins, the password reset, the magic links, the sign-up, the email change and the social login of the address with `SSO_REQUIRED` (`data.connectionId`).
  - Route errors `SSO_NOT_CONFIGURED`, `SSO_ASSERTION_INVALID`, `SSO_REJECTED`, `SSO_REQUIRED`; events `sso.login_succeeded`, `sso.login_failed`; login failure reason `sso_required`; rate limits `rateLimits.sso.ip` and `rateLimits.sso.callbackIp` (the callbacks without a valid state only, IdP-initiated SAML responses included, so that clients sharing an address never block a valid flow).

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`f25153c`](https://github.com/dotpressjs/dotpress/commit/f25153cb90b2b3065ae24b407f77e255bcaca3e0) Thanks [@renoguyon](https://github.com/renoguyon)! - - `@dotpress/auth/testing`: `createMemoryDataProvider({ users })`, a complete data provider in memory (with `transaction()` and `recordEvent()`), for tests and prototypes. Its transactions run one at a time, a failed one undoes only its own writes, and `updatePasswordHash()` is a compare-and-set.
  - `@dotpress/auth/conformance`: `describeDataProvider({ create, reset })`, a Vitest suite asserting the contract of a data provider against the real database (refresh tokens, revocations, transactions). Vitest is an optional peer dependency.

- [#48](https://github.com/dotpressjs/dotpress/pull/48) [`ddf328a`](https://github.com/dotpressjs/dotpress/commit/ddf328a5dfebca36eb6f768d8d22dbc55758b7d2) Thanks [@renoguyon](https://github.com/renoguyon)! - `DataProvider.updatePasswordHash(userId, passwordHash, previousHash)` receives the hash the login checked: store the new hash only while the stored one is still `previousHash` (compare-and-set), so that a password reset or change made during the login is kept. An implementation that ignores the third argument keeps working. Without `updatePasswordHash()`, the login upgrades the hash with `users.setPasswordHash()` after reading the account again. `describeDataProvider()` tests it with the `updatePasswordHash` feature.

### Patch Changes

- Updated dependencies [[`e682400`](https://github.com/dotpressjs/dotpress/commit/e68240007b756b76d24299737f7b335c5c862462)]:
  - @dotpress/core@2.0.0-beta.2
  - @dotpress/mailer@2.0.0-beta.2

## 2.0.0-beta.1

### Patch Changes

- Updated dependencies []:
  - @dotpress/core@2.0.0-beta.1

## 2.0.0-beta.0

### Patch Changes

- [#42](https://github.com/dotpressjs/dotpress/pull/42) [`3c7b664`](https://github.com/dotpressjs/dotpress/commit/3c7b6649c2ff5482c9be3bb40d2cf7780c1afed4) Thanks [@renoguyon](https://github.com/renoguyon)! - First beta of Dotpress 2. The API is complete: until 2.0.0, it changes only from feedback, and each change is listed in this changelog. `@dotpress/auth` is installed with the `beta` tag (without a tag, npm installs the 1.x).
- Updated dependencies [[`3c7b664`](https://github.com/dotpressjs/dotpress/commit/3c7b6649c2ff5482c9be3bb40d2cf7780c1afed4)]:
  - @dotpress/core@2.0.0-beta.0

## 2.0.0-alpha.8

### Patch Changes

- Updated dependencies []:
  - @dotpress/core@2.0.0-alpha.8

## 2.0.0-alpha.7

### Minor Changes

- [#29](https://github.com/dotpressjs/dotpress/pull/29) [`6a2aa47`](https://github.com/dotpressjs/dotpress/commit/6a2aa47f5e94ca2916e3de6b2c08b906cfe023a4) Thanks [@renoguyon](https://github.com/renoguyon)! - **Breaking (prerelease):** the errors of the authentication routes carry their code in the `error` field, with a sentence in `message`, like every error of Dotpress. Before, the code was in `message`, and `error` held the generic code of the status.
  
  ```json
  { "status": 401, "error": "EXPIRED_REFRESH_TOKEN", "message": "The session has expired. Log in again." }
  ```
  
  Clients test `error` (or the status) instead of `message`. The codes are typed by the new `AuthRouteErrorCode` export: `INVALID_LOGIN`, `TOO_MANY_LOGIN_ATTEMPTS`, `NO_TOKENS_PROVIDED`, `INVALID_REFRESH_TOKEN`, `EXPIRED_REFRESH_TOKEN`, `COOKIES_NOT_ENABLED`, `ACCESS_TOKEN_NOT_IN_COOKIE`, `NO_REFRESH_TOKEN`, `NO_ACCESS_TOKEN` and `CROSS_ORIGIN_REQUEST`.

### Patch Changes

- Updated dependencies []:
  - @dotpress/core@2.0.0-alpha.7

## 2.0.0-alpha.6

### Patch Changes

- Updated dependencies [[`eacaf1c`](https://github.com/dotpressjs/dotpress/commit/eacaf1ce2c9168b46c103d89773cade65ed5650e)]:
  - @dotpress/core@2.0.0-alpha.6

## 2.0.0-alpha.5

### Minor Changes

- [#20](https://github.com/dotpressjs/dotpress/pull/20) [`4c9eac4`](https://github.com/dotpressjs/dotpress/commit/4c9eac4479b3c8e3af18b3b5812920aad205ab78) Thanks [@renoguyon](https://github.com/renoguyon)! - API review of the auth package, before the beta. Breaking changes:
  
  - `auth.settings` is no longer public (it exposed the private key), nor `auth.init()`, `AuthInitOptions`, the `Resolved*` types and `extractAccessToken()`. `authPlugin()` only accepts a service created with `createAuth()`.
  - The data provider no longer receives the refresh token in clear: `storeRefreshToken()` gets its `tokenHash` only. `StoreRefreshTokenDto` is renamed `NewRefreshToken`.
  - One name per concept in the contract of the data provider: `sessionId` instead of `familyId`, and `accessTokenId` instead of `jwtId` (and of `AuthSession.tokenId`). `revokeTokenFamily(familyId)` is renamed `revokeSessionTokens(sessionId)`, and `revokeTokens(userId)` `revokeUserTokens(userId)`.
  - New `auth.revokeUserSessions(userId)`: revokes every session of a user, after a password change for instance.
  - `keys.secretKey` is renamed `keys.privateKey`.
  - The setting types are named `*Options`: `AuthOptions`, `AuthCookieOptions`, `ClientOptions`, `SessionOptions`, `LoginThrottleOptions`, `KeyPairOptions`.
  - `createAuth()` (nested settings included) and `authPlugin()` reject unknown options.
  - The durations accept a `Duration`, rounded to the second: `accessTokenTTL: '15m'`, `session: { idleTimeout: '14d' }`, `refreshTokenReuseInterval`, and the `window` of the login limits.
  - `generateAccessToken()` and `generateRefreshToken()` are removed: every access token belongs to a session, and access tokens without session are rejected. `AuthSession.sessionId` is always a string.
  - `hashPassword(password)` no longer takes a cost, `generatePasswordHash(password, { rounds })` takes it as an option, and `MAX_PASSWORD_BYTES` is no longer exported. `setAuthCookies()` no longer takes a third parameter.
  - `clients.isUserRoleAllowed({ userId, role, clientId })` takes an object.
  - The hooks (`onLoginFailed`, `onLoginSuccess`, `onRefreshTokenReuse`) may be synchronous. `LoginErrorType` names the `errorType` of `LoginFailedEvent`.

- [#17](https://github.com/dotpressjs/dotpress/pull/17) [`7c669aa`](https://github.com/dotpressjs/dotpress/commit/7c669aa7398a66d01176819417eb41cb38110a48) Thanks [@renoguyon](https://github.com/renoguyon)! - API review of the core, before the beta. Breaking changes:
  
  - `new HttpError(status, code, message, { data, cause })`: the data and the cause are options. The error helpers take the same options: `notFoundError('Task not found', { data: { id } })`, and `errorResponse(status, code, message, options)`. Unknown options throw a `TypeError`.
  - What adapters need moved to `@dotpress/core/adapter`: `CompiledRoute`, `DotpressRuntime`, `createRouteMatcher()`, `parseQueryString()`, `parseRequestBody()`, `DEFAULT_BODY_LIMIT`, `fromWebRequest()`, `readRequestBody()`, `toWebResponse()`, and the body errors (`malformedBodyError()`, `payloadTooLargeError()`, `unsupportedMediaTypeError()`). Helpers used only by the core tests are no longer exported: `fromWebHeaders()`, `parseCookieHeader()`, `serializeCookie()`, `HTTP_METHODS`, `isHttpMethod()`, `isResponseResult()`, `routeNotFoundError()`, `methodNotAllowedError()`.
  - `NormalizedResponse` has no `kind` anymore: adapters read the type of the `body`.
  - `Router` has no `getRoutes()` and `getResponseFilters()` anymore, and `RouteRecord` is no longer exported. `createApp()` only mounts routers made by `createRouter()`.
  - `createApp()`, the routes (with their `schema` and `meta`) and `createConsoleLogger()` reject unknown options, and the logger an unknown `level`.
  - `Duration` and `parseDuration()` are exported by `@dotpress/core`, no longer by `@dotpress/cache`.
  - `RateLimitStore`, `RateLimitState` and `createMemoryRateLimitStore()` are exported by `@dotpress/core`, to be shared by every rate limit: `@dotpress/auth` no longer exports them, nor `memoryRateLimitStore()`.
  
  `createApp()` warns when several copies of `@dotpress/core` are loaded: the routes declared with one copy are not mounted by the other.

### Patch Changes

- [#23](https://github.com/dotpressjs/dotpress/pull/23) [`7a5edeb`](https://github.com/dotpressjs/dotpress/commit/7a5edeba1d104850a528ffd05909e766332694a4) Thanks [@renoguyon](https://github.com/renoguyon)! - Last lot of the API review, before the beta. Breaking changes:
  
  - One verb per operation: `api.addRoute()` becomes `api.defineRoute()`, `api.addRouteGroup()` becomes `api.createGroup()`, and the global `registerResponseFilter()` becomes `addResponseFilter()`, like the methods of routers and plugins.
  - `RouteResponse` becomes `DocumentedResponse`, and `SchemaDefinition`, `SchemaInput` and `SchemaOutput` become `RouteSchemaDefinition`, `RouteSchemaInput` and `RouteSchemaOutput`.
  - `app.listen()` and `HttpAdapter.listen()` return the address of the server, `{ port, host }`: the actual port with `listen(0)`.
  - `redirect(location, { status, headers })` takes an options object, and checks the status.
  - The `origin` function of the `cors` option and `generateRequestId` receive the request of the app (`DotpressRequest`, with `header()`), not the normalized request of the adapter.
  - `RouteMeta.tags` and `security` accept readonly arrays (`as const`).
  - The options of the adapters have a default type parameter (`HonoAdapterOptions` is `HonoAdapterOptions<Hono>`), and the Fastify adapter refuses to listen twice.
  - `@dotpress/testing` exports the types of its signatures: `EnvelopeLike`, `SentMailAddress` and `ExpectedAddresses`.
  
  The error messages of the configuration follow one format, `fn(): message.`, or the subject they are about (`Route "/users": …`).
- Updated dependencies [[`7a5edeb`](https://github.com/dotpressjs/dotpress/commit/7a5edeba1d104850a528ffd05909e766332694a4), [`7c669aa`](https://github.com/dotpressjs/dotpress/commit/7c669aa7398a66d01176819417eb41cb38110a48)]:
  - @dotpress/core@2.0.0-alpha.5

## 2.0.0-alpha.4

### Patch Changes

- Updated dependencies []:
  - @dotpress/core@2.0.0-alpha.4

## 2.0.0-alpha.3

### Patch Changes

- [#7](https://github.com/dotpressjs/dotpress/pull/7) [`9432ce3`](https://github.com/dotpressjs/dotpress/commit/9432ce318a55287ce2431837075162743dd2389b) Thanks [@renoguyon](https://github.com/renoguyon)! - READMEs: each package describes itself with an example, and links to its pages on the documentation site, dotpress.dev, which holds the guides and the reference.
- Updated dependencies [[`9432ce3`](https://github.com/dotpressjs/dotpress/commit/9432ce318a55287ce2431837075162743dd2389b)]:
  - @dotpress/core@2.0.0-alpha.3

## 2.0.0-alpha.2

### Patch Changes

- Updated dependencies []:
  - @dotpress/core@2.0.0-alpha.2

## 2.0.0-alpha.1

### Patch Changes

- [`70a2f39`](https://github.com/dotpressjs/dotpress/commit/70a2f398dc1d3d7e1986237b2288612e5f595bd4) Thanks [@renoguyon](https://github.com/renoguyon)! - READMEs: Dotpress V2 is published as an alpha. Until 2.0.0, install `@dotpress/auth` with the `alpha` tag (`pnpm add @dotpress/auth@alpha`): without it, `@dotpress/auth` is the 1.x.
- Updated dependencies [[`70a2f39`](https://github.com/dotpressjs/dotpress/commit/70a2f398dc1d3d7e1986237b2288612e5f595bd4)]:
  - @dotpress/core@2.0.0-alpha.1
