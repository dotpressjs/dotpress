# Auth

The settings, routes, errors and contracts of `@dotpress/auth`. For a guide, see [Authentication](/auth/).

## createAuth()

```ts
import { createAuth } from '@dotpress/auth'

const auth = createAuth({ keys, issuer: 'https://api.example.com', dataProvider })
```

| Setting | Default | Description |
| --- | --- | --- |
| `keys` | required | `privateKey` (PKCS#8 PEM) and `publicKey` (SPKI PEM), plus optional `kid` and `additionalPublicKeys`. RS256. See [Keys and rotation](/auth/keys). |
| `issuer` | required | The `iss` claim, checked on every request: the URL of the API, one value per environment and application. |
| `dataProvider` | required | The storage of users and refresh tokens: see [DataProvider](#dataprovider). |
| `audience` | `issuer` | The `aud` claim: the API that accepts the tokens. Checked on every request. |
| `accessTokenTTL` | `'15m'` | Lifetime of the access tokens. |
| `session.idleTimeout` | `'14d'` | The session ends when it is not refreshed during this delay. |
| `session.absoluteTimeout` | none | The session ends this delay after login, even when active. |
| `session.resolve` | — | `({ userId, clientId, method }) => ({ idleTimeout?, absoluteTimeout? })`: lifetimes of a new session, kept by its rotations. |
| `session.touchInterval` | `'5m'` | With the sessions store: the least delay between two writes of `lastActiveAt`. |
| `session.revokeOthersRequiresRecentAuth` | `true` | `POST /auth/sessions/revoke-others` requires an authentication of less than 10 minutes. |
| `claims` | — | `({ userId, clientId, method, session }) => claims`: claims of the app added to each access token. Reserved claims throw. |
| `beforeSession` | — | `({ userId, method, amr, clientId, account, meta }) => { reject: reason } \| { requireMfa: true } \| void`, after the first factor and the account status check: returning `{ reject }` rejects the login with `403 SESSION_REJECTED` and `data.reason`; `{ requireMfa: true }` asks a second factor, with `mfa`. |
| `messages` | — | `{ send(message, { provider, locale, meta }), timing?, channels? }`: delivery of the messages of the account features, or `createAuthMessages()`. `timing`: `'after_commit'` (default) or `'in_transaction'`; `channels`: `['email', 'sms']` by default. See [Messages and links](/auth/messages). |
| `links` | — | `{ baseUrl?, paths?, build? }`: the URLs of the links of the messages, with `baseUrl` or `build()`. `paths` defaults to `/verify-email`, `/reset-password`, `/confirm-email-change` and `/magic-link`. |
| `redirects` | — | `{ allowed }`: the URLs accepted for `redirectTo`. |
| `signUp` | off | `true`, or `{ mode?, schema?, autoLogin? }`: `mode` `'open'` (default), `'invite_only'` or `'closed'`; `autoLogin` `true` without `emailVerification`, `false` with it, refused with `emailVerification.required`. With `autoLogin`, the answer tells whether an address has an account. See [Sign-up](/auth/sign-up). |
| `emailVerification` | off | `true`, or `{ required?, ttl?, autoLogin? }`: `false`, `'24h'`, `false` by default. See [Email verification](/auth/email-verification). |
| `passwordReset` | off | `true`, or `{ ttl?, revokeSessions?, autoLogin? }`: `'1h'`, `true`, `false` by default. See [Password reset](/auth/password-reset). |
| `emailChange` | off | `true`, or `{ ttl?, notifyOldAddress?, revokeSessions? }`: `'1h'`, `true`, `true` by default. See [Email change](/auth/email-verification#email-change). |
| `magicLink` | off | `true`, or `{ ttl?, signUp? }`: `'15m'`, `false` by default. See [Magic link](/auth/magic-link). |
| `handoff` | off | `true`, or `{ ttl?, pkce? }`: `'60s'`, `'required'` (or `'optional'`) by default; `POST /auth/token`. See [Handoff codes](/auth/magic-link#handoff-codes). |
| `mfa` | off | `{ required?, totp?, email?, sms?, recoveryCodes?, trustedDevices?, maxFactors?, challenge? }`: see [mfa settings](#mfa-settings) and [Multi-factor authentication](/auth/mfa). |
| `passkeys` | off | `createPasskeys({ rpName, rpId, origins, … })` of `@dotpress/auth/passkeys`: see [Subpath exports](#subpath-exports) and [Passkeys](/auth/passkeys). |
| `oauth` | off | `createOAuth({ providers, redirectBaseUrl, signUp?, linking?, storeTokens? })` of `@dotpress/auth/oauth`; needs `secrets.keys`, `redirects.allowed` and `rateLimits` (not `false`: its store keeps the used states). See [Subpath exports](#subpath-exports) and [Social login](/auth/oauth). |
| `sso` | off | `createSso({ baseUrl, resolveUser, connections \| findConnection, discover?, trustIdpMfa?, replayStore?, protocols?, fetch? })` of `@dotpress/auth/sso`, with `createSamlProtocol()` of `@dotpress/auth/saml` for SAML (which requires `replayStore`); needs `secrets.keys`, `redirects.allowed` and `rateLimits` (not `false`: its store keeps the used states). See [Subpath exports](#subpath-exports) and [Enterprise SSO](/auth/sso). |
| `clients` | — | `{ allowed, required?, isUserRoleAllowed?({ userId, role, clientId }), sessions? }`: see [Clients](/auth/clients). |
| `cookies` | disabled | The cookie mode: see [Cookie settings](#cookie-settings). |
| `rateLimits` | enabled, in memory | `{ store?, login?, signUp?, emailRequests?, tokenChecks?, stepUp?, mfa?, passkeys?, oauth?, sso? }`, or `false` (refused with `oauth` and `sso`, whose used states live in the store: turn the limits off one by one instead): see [Rate limits](#rate-limits) and [Brute force protection](/auth/passwords#brute-force-protection). |
| `beforeLogin` | — | `({ username, clientId, ipAddress, req }) => …`, after the rate limits and before the password check. Return an `HttpError` to reject the attempt. |
| `onLoginSuccess` | — | Called with `{ userId, username, clientId, ipAddress }`. |
| `onLoginFailed` | — | Called with `{ username, errorType, clientId, ipAddress }`. `errorType`: `invalid_username`, `invalid_password`, `invalid_role`, `too_many_attempts`, `account_suspended`, `account_disabled`, `email_not_verified` or `sso_required`. |
| `password.hasher` | `createBcryptHasher()` (cost 12) | Hashes new passwords, and the dummy hash compared for unknown users. See [Hashers](/auth/passwords#hashers). |
| `password.legacyHashers` | `[]` | Hashers that only verify existing hashes, upgraded at login. |
| `password.policy` | `{ minLength: 8, maxLength: 128, forbidIdentifier: true }` | Rules of `auth.passwords.check()`, plus an optional `isCompromised(password)`. See [Password policy](/auth/passwords#password-policy). |
| `password.changeRequiresMfa` | `true` | With `mfa`: a user with factors or passkeys changes the password within 10 minutes of a second factor (`403 MFA_REQUIRED`). |
| `secrets.keys` | — | `[{ id, key }]`: 32-byte keys in base64 (`openssl rand -base64 32`), the first one active. They encrypt the secrets that the features store. |
| `onEvent` | — | Called with each [event](/auth/events) after its step. Errors are logged and ignored. |
| `usernameClaim` | `false` | Writes the `username` claim in the access tokens. |
| `getUserRoles` | `user.roles`, or `user.role` | The roles checked by `requireRole()`. |
| `refreshTokenReuseInterval` | `'10s'` | Delay after its first use during which a refresh token presented again gets a new pair in the same session. A stolen token used within it goes undetected: keep it short. `0` disables it. |
| `onRefreshTokenReuse` | — | Called with `{ userId, sessionId, accessTokenId }` when a session is revoked because a used refresh token came back. |

The durations are [`Duration` values](/concepts/options#durations), rounded to the second: a number of seconds, or a string like `'15m'` or `'14d'`. Invalid or unknown settings make `createAuth()` throw, and so does a data provider without a method that an enabled feature calls (the error names the missing methods); a missing `issuer`, a `publicKey` that does not match the `privateKey`, or a PKCS#1 key make the app fail at startup, with an explicit message.

### mfa settings

| Setting | Default | Description |
| --- | --- | --- |
| `required` | `'when_enrolled'` | `'when_enrolled'`, `'always'`, or `({ userId, account, status }) => boolean`: who passes a second factor at login. |
| `totp` | off | `{ issuer, digits?, period?, window? }`: `issuer` is the name shown by the authenticator apps; `digits` `6` (or `8`), `period` `30` seconds, `window` `1` step (0 to 3). Needs `secrets.keys`. |
| `email`, `sms` | off | `true`, or `{ ttl? }` (`'10m'`): codes by email or SMS. Need `messages`; `sms` needs a `messages` that delivers SMS (`channels` with `'sms'`), and takes `allow(phoneNumber)` (`SmsNumberFilter`), the numbers that may be enrolled (`403 PHONE_NUMBER_NOT_ALLOWED`). Their enrollment needs a verified address. |
| `recoveryCodes` | off | `true`, or `{ count? }` (`10`). Needs `secrets.keys`. |
| `trustedDevices` | off | `true`, or `{ ttl? }` (`'30d'`): devices that skip the second factor of an enrolled user; never the one asked by `required: 'always'` or `beforeSession`. |
| `maxFactors` | `5` | Factors per user. |
| `challenge` | `{ ttl: '10m', maxAttempts: 5 }` | Lifetime and attempts of a login challenge: exactly `maxAttempts` tries, also in parallel. |

`mfa` needs at least one factor: `totp`, `email`, `sms` or `passkeys`.

### Rate limits

Each key takes a `{ max, window, count? }`, a list of them (all checked), or `false`. `count`: `'attempts'` (default) counts every attempt, `'failures'` only the failed ones, and needs a store with `peek()`. A request refused by one limit adds nothing to the others. The IP limits always count: requests without client address share the `unknown` counter, a warning is logged once, and an error at each `429` of such a request (behind a proxy, give the adapter a `getIp`).

| Setting | Default | Counts |
| --- | --- | --- |
| `store` | in memory | The counters. Use a shared store with several instances. |
| `login.usernameAndIp` | 5 per minute | Logins per username and IP address, reset by a success. |
| `login.username` | 100 per hour | Logins per username. |
| `login.ip` | off | Logins per IP address. |
| `signUp.ip`, `signUp.email` | 5 per hour, 3 per hour | Sign-ups per IP address, and per address. |
| `emailRequests.email`, `emailRequests.ip` | 3 per hour, 10 per hour | Requests that send a link, per address and per IP address: `/email/resend`, `/password/forgot`, `/email/change`, `/magic-link`. |
| `tokenChecks.ip` | 10 per 15 minutes | Checks of a token or a code per IP address: `/email/verify`, `/password/reset`, `/email/change/confirm`, `/magic-link/verify`, `/token`, `/mfa/verify`, `/mfa/passkey/options`, `/passkeys/login`. |
| `stepUp.user` | 10 failures and 30 attempts per 15 minutes | Wrong passwords and codes per user, under a ceiling of attempts: `/password/change`, `/email/change` with `currentPassword`, `/mfa/factors/:id/confirm`, `/step-up`. |
| `mfa.sendCode` | 5 per 15 minutes | Codes sent by email or SMS per user: `/mfa/send`, `/step-up/send`, the enrollment of an email or SMS factor. |
| `mfa.verify` | 10 failures and 30 attempts per 15 minutes | Wrong second factors per user, under a ceiling of attempts: `/mfa/verify`, `/step-up`. |
| `mfa.enrollIp`, `mfa.phoneNumber` | 10 per hour, 3 per hour | `POST /mfa/factors` per IP address; codes sent per phone number: `POST /mfa/factors`, `/mfa/send`, `/step-up/send`. |
| `passkeys.ip` | 30 per 15 minutes | Passkey login challenges per IP address. |
| `oauth.ip`, `oauth.callbackIp` | 30 per 15 minutes | OAuth flows started, and OAuth callbacks without a valid state, per IP address: the callbacks of valid flows are not counted. |
| `sso.ip`, `sso.callbackIp` | 30 per 15 minutes | SSO flows started and discoveries, and SSO callbacks without a valid state (IdP-initiated SAML responses included), per IP address: the callbacks of valid flows are not counted. |

Over a limit, the routes answer `429` with `Retry-After` and `data.retryAfterSeconds`: `TOO_MANY_LOGIN_ATTEMPTS` for the login, `TOO_MANY_REQUESTS` for the others.

### Cookie settings

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `false` | Enables the cookie mode: login with `mode: 'cookie'`. |
| `accessTokenInCookie` | `false` | Also sets the access token as a cookie. Recommended for browsers. |
| `httpOnly` | `true` | Hides the cookies from the JavaScript of the page. |
| `secure` | `true` | HTTPS only. Chrome and Firefox accept secure cookies on `http://localhost`, Safari does not: see [Cookies](/auth/cookies#the-cookies). |
| `sameSite` | `'lax'` | `SameSite` of the access token cookie. |
| `refreshTokenSameSite` | `'strict'` | `SameSite` of the refresh token cookie; `'none'` when `sameSite` is `'none'`. |
| `trustedOrigins` | the `cors` origins with credentials, else `[]` | Other origins allowed to send authenticated cookie requests. |
| `domain` | — | Domain of the cookies. Without it, the host only. |
| `path` | `'/'` | Path of the access token cookie. |
| `refreshTokenPath` | the path of the auth routes | Path of the refresh token cookie. |
| `accessTokenName` | `__Host-dotpress_access_token` | Name of the access token cookie. |
| `refreshTokenName` | `__Secure-dotpress_refresh_token` | Name of the refresh token cookie. |
| `trustedDeviceName` | `__Secure-dotpress_trusted_device` | Name of the [trusted device](/auth/mfa#trusted-devices) cookie, with the path of the refresh token cookie, `SameSite=Lax` (`None` with `refreshTokenSameSite: 'none'`). |

See [Cookie mode and CSRF](/auth/cookies).

## authPlugin()

```ts
authPlugin(auth, { prefix: '/auth', routes: true, jwks: false })
```

| Option | Default | Description |
| --- | --- | --- |
| `prefix` | `'/auth'` | Prefix of the routes. |
| `routes` | `true` | `false` keeps only the authentication of the requests. An object turns routes off by name (`AuthRouteName`, the Toggle column of [Routes](#routes)), to replace them with routes of the app: `{ login: false }` keeps the others. An unknown name throws. |
| `jwks` | `false` | Publishes the public keys at `GET /.well-known/jwks.json`, cached 5 minutes. |

The plugin is named `auth`, provides `ctx.user` and `ctx.auth`, and declares the `bearerAuth` security scheme (`AUTH_SECURITY_SCHEMES`) for OpenAPI.

### Routes

The routes of a feature exist when the feature is on.

| Route | Toggle | Body | Response |
| --- | --- | --- | --- |
| `POST /auth/login` | `login` | `{ username, password, clientId?, mode?, trustedDeviceToken? }` | `status: 'authenticated'`, the tokens (see below), `userId`, `expiresIn`, `expiresAt`, `sessionExpiresAt?`; or `status: 'mfa_required'`, `challengeToken`, `expiresAt`, `factors`, `passkey`, `recoveryCode` with [`mfa`](/auth/mfa#login) |
| `POST /auth/refresh` | `refresh` | `{ accessToken, refreshToken }`, or cookies | `userId`, the new pair, `expiresIn`, `expiresAt`, `sessionExpiresAt?` |
| `GET /auth/me` | `me` | — | The user (`AuthUser`) |
| `POST /auth/restore` | `restore` | — (cookies) | `userId`, `user`, `expiresIn`, `expiresAt`, `sessionExpiresAt?`. Requires `cookies.accessTokenInCookie`. |
| `POST /auth/logout` | `logout` | `{ refreshToken?, scope? }` | `{ success: true }`, and the cookies cleared. `scope: 'all'` from an impersonation session: `403 IMPERSONATION_FORBIDDEN`. |
| `GET /auth/sessions` | `sessions` | — | The active sessions of the user: `id`, `current`, `clientId?`, `method`, `amr`, `createdAt`, `lastActiveAt`, `expiresAt?`, `ipAddress`, `userAgent`, `impersonated`. With the sessions store. The `/auth/sessions` routes refuse impersonation sessions. |
| `DELETE /auth/sessions/:sessionId` | `revokeSession` | — | `{ success }`. With the sessions store. |
| `POST /auth/sessions/revoke-others` | `revokeOtherSessions` | — | `{ success }`. With the sessions store; an authentication of less than 10 minutes, unless `session.revokeOthersRequiresRecentAuth: false`. |
| `POST /auth/sign-up` | `signUp` | `{ email, password, ...schema, redirectTo?, codeChallenge?, mode? }` | `202 { status: 'verification_sent' \| 'accepted' }`, or `status: 'authenticated'` and a session with `signUp.autoLogin`. `codeChallenge` binds the verification link to the browser. See [Sign-up](/auth/sign-up). |
| `POST /auth/email/verify` | `verifyEmail` | `{ token, codeVerifier?, password?, mode? }` | `{ status: 'verified' }`, with `passwordRemoved: true` when the link, opened without the verifier of the sign-up nor the password, claimed an account with a password; and a session with `emailVerification.autoLogin`. See [Email verification](/auth/email-verification#binding-the-link-to-the-browser). |
| `POST /auth/email/resend` | `resendVerification` | `{ email, redirectTo? }` | `202 { status: 'accepted' }` |
| `POST /auth/password/forgot` | `forgotPassword` | `{ email, redirectTo? }` | `202 { status: 'accepted' }`. See [Password reset](/auth/password-reset). |
| `POST /auth/password/reset` | `resetPassword` | `{ token, password, mode? }` | `{ status: 'password_reset' }`, and a session with `passwordReset.autoLogin` |
| `POST /auth/password/change` | `changePassword` | `{ currentPassword, newPassword }` | `{ status: 'password_changed' }`. With `users.setPasswordHash()`. See [Password change](/auth/password-reset#change). |
| `POST /auth/email/change` | `changeEmail` | `{ newEmail, currentPassword?, redirectTo? }` | `202 { status: 'accepted' }`. Without `currentPassword`, an authentication of less than 10 minutes; with `mfa`, a second factor within 10 minutes for a user who has one. See [Email change](/auth/email-verification#email-change). |
| `POST /auth/email/change/confirm` | `confirmEmailChange` | `{ token }` | `{ status: 'email_changed' }`. Authenticated, in a session of the user who asked the change: a link of another account answers `400 INVALID_TOKEN`. |
| `POST /auth/magic-link` | `requestMagicLink` | `{ email, redirectTo?, codeChallenge?, clientId? }` | `202 { status: 'accepted' }`. See [Magic link](/auth/magic-link). |
| `POST /auth/magic-link/verify` | `verifyMagicLink` | `{ token, codeVerifier?, mode?, trustedDeviceToken? }` | The answer of a login |
| `POST /auth/token` | `exchangeHandoff` | `{ code, codeVerifier?, mode?, trustedDeviceToken? }` | The answer of a login. See [Handoff codes](/auth/magic-link#handoff-codes). |
| `POST /auth/mfa/send` | `mfaChallenge` | `{ challengeToken, factorId? }` | `{ factorId, expiresAt }`. See [Multi-factor authentication](/auth/mfa). |
| `POST /auth/mfa/verify` | `mfaChallenge` | `{ challengeToken, method, code?, response?, factorId?, rememberDevice?, mode? }` | The answer of a login, with `trustedDeviceToken` for `rememberDevice` in body mode |
| `POST /auth/mfa/passkey/options` | `mfaChallenge` | `{ challengeToken }` | `{ options }`. With `passkeys`. See [Passkeys](/auth/passkeys#second-factor). |
| `GET /auth/mfa/factors` | `mfaFactors` | — | The factors: `id`, `type`, `label`, `primary`, `verified`, `phoneNumber?`, `createdAt`, `lastUsedAt`. See [Factors](/auth/mfa#factors). |
| `POST /auth/mfa/factors` | `mfaFactors` | `{ type, label?, phoneNumber? }` | `{ factorId, secret?, otpauthUri?, challengeToken? }` |
| `POST /auth/mfa/factors/:id/confirm` | `mfaFactors` | `{ code, challengeToken? }` | `{ status: 'enrolled', recoveryCodes? }` |
| `POST /auth/mfa/factors/:id/primary`, `DELETE /auth/mfa/factors/:id` | `mfaFactors` | — | `{ status: 'primary' }`, `{ status: 'removed' }` |
| `POST /auth/mfa/recovery-codes` | `mfaFactors` | — | `{ recoveryCodes }` |
| `GET /auth/trusted-devices`, `DELETE /auth/trusted-devices/:id`, `DELETE /auth/trusted-devices` | `trustedDevices` | — | The devices (`id`, `label`, `createdAt`, `expiresAt`), `{ revoked: boolean }`, `{ revoked: number }`. With `mfa.trustedDevices`. See [Trusted devices](/auth/mfa#trusted-devices). |
| `POST /auth/step-up/send` | `stepUp` | `{ factorId? }` | `{ challengeToken, factorId, expiresAt }`. See [Step-up](/auth/step-up). |
| `POST /auth/step-up/passkey/options` | `stepUp` | — | `{ challengeToken, expiresAt, options }`. With `passkeys`. |
| `POST /auth/step-up` | `stepUp` | `{ method, password?, code?, response?, factorId?, challengeToken?, mode? }` | A new pair: the tokens, `expiresIn`, `expiresAt`, `sessionExpiresAt?`, `reauthenticatedAt`, `mfaVerifiedAt?` |
| `POST /auth/passkeys/login/options`, `POST /auth/passkeys/login` | `passkeyLogin` | —, `{ challengeToken, response, mode?, trustedDeviceToken? }` | `{ challengeToken, expiresAt, options }`; the answer of a login. With `passkeys.passwordless`. See [Passkeys](/auth/passkeys#login). |
| `POST /auth/passkeys/registration/options`, `POST /auth/passkeys/registration` | `passkeys` | —, `{ challengeToken, response, name? }` | `{ challengeToken, expiresAt, options }`, `{ passkeyId, recoveryCodes? }`. See [Managing the passkeys](/auth/passkeys#managing-the-passkeys). |
| `GET /auth/passkeys`, `PATCH /auth/passkeys/:id`, `DELETE /auth/passkeys/:id` | `passkeys` | —, `{ name }`, — | `{ passkeys }`, `{ status: 'renamed' }`, `{ status: 'removed' }` |
| `GET /auth/oauth/:provider/start`, `GET`, `POST /auth/oauth/:provider/callback` | `oauth` | `?redirectTo&mode&codeChallenge`, the parameters of the provider | `302` to the provider; `302` to `redirectTo` with the cookies, `?challenge=`, `?code=`, `?linked=` or `?error=`. `start` exists with `cookies.enabled` (`mode=cookie`) or `handoff` (`mode=body`); `POST` for the `form_post` providers. See [Social login](/auth/oauth#login). |
| `POST /auth/oauth/:provider/link` | `oauth` | `{ redirectTo? }` | `{ url }`. See [Linking](/auth/oauth#linking). |
| `GET /auth/identities`, `DELETE /auth/identities/:id` | `identities` | — | `{ identities }`, `{ status: 'removed' }` |
| `POST /auth/sso/discover` | `ssoDiscover` | `{ email }` | `{ connectionId, enforced }` or `{ connectionId: null }`. With `sso.discover`. See [Discovery and enforcement](/auth/sso#discovery-and-enforcement). |
| `GET /auth/sso/:connectionId/start`, `GET /auth/sso/:connectionId/oidc/callback`, `POST /auth/sso/:connectionId/saml/acs`, `GET /auth/sso/:connectionId/saml/metadata` | `sso` | `?redirectTo&mode&codeChallenge`, the parameters of the IdP, the form of the IdP, — | `302` to the IdP; `303` to `redirectTo` with the cookies, or `302` with `?challenge=`, `?code=` or `?error=`; the SAML metadata. `start` exists with `cookies.enabled` (`mode=cookie`) or `handoff` (`mode=body`). See [Enterprise SSO](/auth/sso#login). |

The routes that change the factors, the recovery codes, the passkeys and the linked identities (`/oauth/:provider/link` included) require an authentication of less than 10 minutes and refuse impersonation sessions; the lists only require a user, and the passkey rename a user outside an impersonation session. The factor, recovery code and passkey routes also require, from a user with a verified factor or a passkey, a second factor within 10 minutes (`403 MFA_REQUIRED`). With `mode: 'cookie'`, the routes that set the cookies (`/login`, `/sign-up`, `/email/verify`, `/password/reset`, `/magic-link/verify`, `/token`, `/mfa/verify`, `/passkeys/login`, `/step-up`) refuse an untrusted origin (`403 CROSS_ORIGIN_REQUEST`).

| Configuration | Cookies | Tokens in the body |
| --- | --- | --- |
| Body mode | — | `accessToken`, `refreshToken` |
| `cookies: { enabled: true }`, `mode: 'cookie'` | refresh token | `accessToken` |
| `cookies: { enabled: true, accessTokenInCookie: true }`, `mode: 'cookie'` | both | none |

`expiresAt` is the expiration of the access token; `sessionExpiresAt` is set when an absolute timeout applies.

### Errors

The routes answer the standard error format. The `error` field holds the code, typed `AuthRouteErrorCode`: test it, or the status. The `message` is a sentence for people, and may change.

```json
{ "status": 401, "error": "EXPIRED_REFRESH_TOKEN", "message": "The session has expired. Log in again." }
```

| Status | `error` | When |
| --- | --- | --- |
| `400` | `VALIDATION_FAILED` | Invalid body, or a `clientId` outside `clients.allowed` |
| `401` | `INVALID_LOGIN` | Unknown username, wrong password, account without password, or a role not allowed for the client |
| `429` | `TOO_MANY_LOGIN_ATTEMPTS` | Over a login rate limit, with `Retry-After` and `data.retryAfterSeconds` |
| `401` | `NO_TOKENS_PROVIDED` | `/auth/refresh` without tokens, in the body or as cookies |
| `401` | `INVALID_REFRESH_TOKEN` | Unknown, revoked or reused refresh token, an access token that does not match, or a user `findUserById()` no longer returns |
| `401` | `EXPIRED_REFRESH_TOKEN` | The session reached its inactivity or absolute timeout |
| `401` | `SESSION_REVOKED` | `/auth/step-up`: the session was revoked during the step-up. OAuth link callback (`?error=`): the session that started the link was revoked or ended |
| `401` | `COOKIES_NOT_ENABLED`, `ACCESS_TOKEN_NOT_IN_COOKIE` | `/auth/restore` without the cookie mode, or without `accessTokenInCookie` |
| `401` | `NO_REFRESH_TOKEN`, `NO_ACCESS_TOKEN` | `/auth/restore` without one of the cookies |
| `403` | `CROSS_ORIGIN_REQUEST` | A cookie request from an untrusted origin, on `/auth/refresh`, `/auth/restore` or `/auth/logout`; or `mode: 'cookie'` from such an origin on a route that sets the cookies |
| `401` | `UNAUTHORIZED` | `/auth/logout` with `scope: 'all'`, without a valid access token or an active refresh token |
| `403` | `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` | Valid credentials, account suspended, or disabled |
| `403` | `REAUTHENTICATION_REQUIRED` | `requireRecentAuth()`, with `data: { maxAgeSeconds, methods }` |
| `403` | `MFA_REQUIRED` | `requireMfa()`, with `data.maxAgeSeconds` when given; the password change, the email change, and the factor, recovery code and passkey routes, of a user with a factor or a passkey without a second factor in the last 10 minutes (`data.maxAgeSeconds: 600`) |
| `403` | `IMPERSONATION_FORBIDDEN` | `forbidImpersonation`, `requireRecentAuth()`, and the session, step-up, factor, passkey, identity, trusted device revocation, password change, email change and email change confirmation routes in an impersonation session; `/auth/logout` with `scope: 'all'` from one |
| `404` | `SESSION_NOT_FOUND` | `DELETE /auth/sessions/:sessionId` of an unknown session, or of another user |
| `403` | `EMAIL_NOT_VERIFIED` | Valid password, unverified account, with `emailVerification.required`; or the enrollment of an email or SMS factor by an account with an unverified address |
| `403` | `PHONE_NUMBER_NOT_ALLOWED` | The enrollment of a phone number refused by `mfa.sms.allow` |
| `400` | `WEAK_PASSWORD` | A new password against the policy, with `data.rule` |
| `403` | `SIGN_UP_DISABLED` | `signUp.mode: 'closed'`: the sign-up, a magic link of an unknown address, a social login of a new user |
| `400` | `SIGN_UP_REJECTED` | `signUpRejected(reason)` thrown by `users.create()`, with `data.reason` |
| `400` | `INVALID_TOKEN` | An unknown, expired or used link, or a password reset link sent to a previous address |
| `401` | `INVALID_PASSWORD` | Wrong current password (password or email change, step-up); wrong `password` at `/auth/email/verify` |
| `409` | `PASSWORD_NOT_SET` | Password change of an account without password |
| `409` | `EMAIL_TAKEN` | Email change confirmed after another account took the address |
| `429` | `TOO_MANY_REQUESTS` | Over a rate limit other than login, with `Retry-After` and `data.retryAfterSeconds` |
| `503` | `PROVIDER_UNAVAILABLE` | A message that cannot be delivered (email change, code of a second factor), or an OAuth provider or OpenID Connect IdP that does not answer |
| `400` | `INVALID_CODE_VERIFIER` | A PKCE `codeVerifier` missing or wrong (magic link, handoff code); a `codeVerifier` that does not match a verification link, without `password` |
| `400` | `CODE_CHALLENGE_REQUIRED` | `auth.handoff.issue()` without `codeChallenge`, or an OAuth or SSO start route with `mode=body` without a valid `codeChallenge`, with `handoff.pkce: 'required'` |
| `403` | `SESSION_REJECTED` | `beforeSession` returned `{ reject: reason }`, with `data.reason` |
| `401` | `INVALID_MFA_CHALLENGE` | An unknown, expired, used or exhausted challenge of `/auth/mfa/send` or `/auth/mfa/verify` |
| `400` | `INVALID_CODE` | A wrong code or passkey of a second factor |
| `403` | `MFA_ENROLLMENT_REQUIRED` | `mfa.required` asks a second factor of a user without factor nor verified address, or of a user whose only factor is the passkey of a login without user verification |
| `404` | `MFA_FACTOR_NOT_FOUND` | An unknown factor, or a factor type not enabled |
| `409` | `MFA_FACTOR_LIMIT_REACHED`, `MFA_FACTOR_ALREADY_ENROLLED`, `MFA_FACTOR_NOT_VERIFIED`, `MFA_NOT_ENABLED` | `mfa.maxFactors` reached, a factor of the same type, a pending factor made primary, recovery codes without factor nor passkey |
| `401` | `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID` | An invalid passkey response or an unknown, expired or used challenge; a cloned passkey |
| `404` | `PASSKEY_NOT_FOUND` | An unknown passkey, or a user without passkey |
| `409` | `PASSKEY_ALREADY_REGISTERED`, `PASSKEY_LIMIT_REACHED`, `LAST_LOGIN_METHOD` | A passkey already stored, `passkeys.maxPerUser` reached, the last way to log in of an account (no password, no other passkey nor identity) |
| `400` | `OAUTH_STATE_INVALID` | A missing, expired, already used or foreign OAuth or SSO state cookie |
| `401` | `OAUTH_FAILED` | A refused consent, or an invalid answer of the provider |
| `403` | `OAUTH_EMAIL_NOT_VERIFIED` | A new provider account without verified address |
| `409` | `ACCOUNT_LINK_REQUIRED`, `IDENTITY_ALREADY_LINKED` | An account uses the address of the provider account, with `oauth.linking: 'explicit'`; the provider account is linked to another user |
| `404` | `IDENTITY_NOT_FOUND` | An unknown identity, or an identity of another user |
| `404` | `SSO_NOT_CONFIGURED` | An unknown or disabled SSO connection |
| `401` | `SSO_ASSERTION_INVALID` | An invalid answer of the IdP (signature, issuer, audience, expiration, request, replay) |
| `403` | `SSO_REJECTED` | `ssoRejected(reason)` thrown by `resolveUser`, or an IdP account linked to another user, with `data.reason` |
| `403` | `SSO_REQUIRED` | Another way in for an address whose domain enforces SSO (login, sign-up, password reset, magic link, email change, social login), with `data.connectionId` |

Outside the routes, the services throw an `AuthError` with a `code` (`AuthErrorCode`) and `data`: the codes of the table they share with the routes, plus `INVALID_ACCESS_TOKEN`, `INVALID_REFRESH_TOKEN`, `EXPIRED_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSED`, `ACCOUNT_NOT_FOUND` (an unknown, suspended or disabled account) and `CLIENT_NOT_ALLOWED`.

## Guards

| Middleware | Answers | Guarantees |
| --- | --- | --- |
| `requireAuth` | `401` without user | `ctx.user: AuthUser`, `ctx.auth: AuthSession` |
| `requireRole(...roles)` | `401` without user, `403` without one of the roles | the same |
| `requireClient(...clientIds)` | `401` without user, `403` for a token of another client | the same |
| `requireRecentAuth({ maxAge })` | `403 REAUTHENTICATION_REQUIRED` beyond `maxAge` since the last authentication, `403 IMPERSONATION_FORBIDDEN` for an impersonation | the same |
| `requireMfa({ maxAge? })` | `403 MFA_REQUIRED` without MFA | the same |
| `requireAuthMethod(...methods)` | `403` for a session of another method | the same |
| `forbidImpersonation` | `403 IMPERSONATION_FORBIDDEN` for an impersonation | the same |

A `401` gets a `WWW-Authenticate: Bearer` header (RFC 6750), with `error="invalid_token"` when the request carried an expired, revoked or invalid token. See [Protecting routes](/auth/protecting-routes).

## The service

| Method | Description |
| --- | --- |
| `generateTokensForUser({ userId, username?, clientId?, method?, amr?, meta? })` | Generates and stores a token pair, starting a session. Returns the tokens and `sessionId`. |
| `refreshTokens({ accessToken, refreshToken })` | Rotates a pair. Returns the new pair, `userId` and `user`. |
| `verifyAccessToken(accessToken)` | Verifies a valid access token and its session (its record, and `isSessionRevoked` when defined), and returns its `AuthSession`. |
| `revokeSession(refreshToken, { scope? })` | Revokes the session of a refresh token, or every session of the user with `scope: 'all'`. Returns `{ userId, sessionId }`, or `undefined` when nothing was revoked. |
| `revokeUserSessions(userId)` | Revokes every session of a user, on every device (reason `admin`): after a password change, or when an account is disabled. |
| `sessions.list(userId)`, `sessions.revoke(sessionId, reason?)`, `sessions.revokeAll(userId, reason?, { exceptSessionId? })` | The sessions of a user, and their revocation. `list` and `exceptSessionId` need the sessions store. |
| `sessions.markReauthenticated(sessionId, { amr })` | Records an authentication in a session, for `requireRecentAuth()` and `requireMfa()`. |
| `sessions.impersonate({ actorId, userId, absoluteTimeout, clientId?, meta? })`, `sessions.endImpersonation(sessionId)` | Impersonation sessions. See [Impersonation](/auth/sessions#impersonation). |
| `passwords.hash(password)` | Hash with the active hasher. The bcrypt hasher throws beyond 72 bytes. |
| `passwords.verify(password, hash)` | Verifies with the hasher that owns the hash; a missing hash (unknown user, account without password) is compared with a dummy one, in the same time, and gives `false`. |
| `passwords.needsRehash(hash)` | Whether a hash comes from a legacy hasher, or from the active one with other parameters. |
| `passwords.check(password, { email?, username? })` | `{ valid: true }`, or `{ valid: false, rule }` against the policy. |
| `passwords.change({ userId, currentPassword, newPassword, sessionId?, mfaVerifiedAt?, meta?, locale? })` | Changes a password and revokes the other sessions. See [Password change](/auth/password-reset#change). |
| `signUp.register()`, `emailVerification.resend()`, `emailVerification.verify()`, `passwordReset.request()`, `passwordReset.complete()`, `emailChange.request()`, `emailChange.confirm()`, `magicLink.request()`, `magicLink.verify()`, `handoff.issue()`, `handoff.exchange()` | The services of the account features, defined when the feature is on (and typed so). They throw an `AuthError`, never an HTTP error: the routes map its `code` to their error. A rejected login throws `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED`, `CLIENT_NOT_ALLOWED` (answered `401 INVALID_LOGIN`), `MFA_ENROLLMENT_REQUIRED`, `SSO_REQUIRED` with `connectionId` in `data`, or `SESSION_REJECTED` with the `reason` of `beforeSession` in `data`. A login that needs a second factor returns `{ status: 'mfa_required', challenge }`. |
| `mfa.challenge.send()`, `mfa.challenge.verify()`, `mfa.challenge.passkeyOptions()`, `mfa.factors.list()`, `mfa.factors.startEnrollment()`, `mfa.factors.confirm()`, `mfa.factors.setPrimary()`, `mfa.factors.remove()`, `mfa.recoveryCodes.regenerate()`, `stepUp.send()`, `stepUp.passkeyOptions()`, `stepUp.verify()` | With `mfa`. The factor and recovery code services take `mfaVerifiedAt` (the last second factor of the session), and `confirm()` the `sessionId`. See [Multi-factor authentication](/auth/mfa#services) and [Step-up](/auth/step-up). |
| `trustedDevices.list(userId)`, `trustedDevices.revoke({ userId, deviceId })`, `trustedDevices.revokeAll(userId)` | With `mfa.trustedDevices` and the `trustedDevices` store. See [Trusted devices](/auth/mfa#trusted-devices). |
| `passkeys.login.options()`, `passkeys.login.verify()`, `passkeys.registration.options()`, `passkeys.registration.verify()`, `passkeys.list()`, `passkeys.rename()`, `passkeys.remove()` | With `passkeys`. With `mfa`, the registration and the removal take `mfaVerifiedAt`, and `registration.verify()` the `sessionId`. See [Passkeys](/auth/passkeys#services). |
| `oauth.start()`, `oauth.callback()`, `oauth.identities.list()`, `oauth.identities.unlink()`, `oauth.identities.tokens()` | With `oauth`. `start({ linkUserId, linkSessionId })` (given together) starts a link, refused at the callback once that session ends. `identities.tokens({ userId, identityId })` returns the decrypted provider tokens, or `undefined`. See [Social login](/auth/oauth#services). |
| `sso.discover()`, `sso.start()`, `sso.finish()`, `sso.metadata()` | With `sso`. See [Enterprise SSO](/auth/sso#services). |
| `setAuthCookies(res, tokens)`, `clearAuthCookies(res)` | Set or clear the cookies, in a route. |
| `isCookieAuthenticationAllowed(req)` | `Promise<boolean>`: the protection against cross-site requests of the plugin. |
| `getSessionExpiresAt(session)` | End of a session with an absolute timeout. |
| `getJwks()` | The public keys, as a JSON Web Key Set. |
| `getUserRoles(user)` | The roles of a user. |

`@dotpress/auth` also exports, without a service: `hashPassword(password, { hasher? })` (bcrypt by default), `createBcryptHasher({ rounds? })` (cost `12`, from 4 to 31), `isPasswordTooLong(password)` (beyond the 72 bytes of bcrypt), `signUpRejected(reason)`, `ssoRejected(reason)` and `AUTH_SECURITY_SCHEMES`.

## Subpath exports

| Import | Exports |
| --- | --- |
| `@dotpress/auth/argon2` | `createArgon2idHasher({ memory?, iterations?, parallelism?, hashLength?, saltLength? })`: argon2id of `node:crypto` (Node.js 24.7 or later), with `19456` KiB, `2`, `1`, `32` and `16` bytes by default. `hashPassword(password, { hasher? })`, with argon2id by default. See [Hashers](/auth/passwords#hashers). |
| `@dotpress/auth/messages` | `createAuthMessages({ mailer, sms?, templates?, timing? })`: a `messages` setting that sends the emails with `@dotpress/mailer` and, with `sms` (`{ send({ to, text }) }`), the SMS codes; `templates: { email?, sms? }` replaces the defaults, `DEFAULT_AUTH_MAIL_TEMPLATES` and `DEFAULT_AUTH_SMS_TEMPLATES`. See [Messages and links](/auth/messages#with-createauthmessages). |
| `@dotpress/auth/passkeys` | `createPasskeys({ rpName, rpId, origins, userVerification?, residentKey?, attestation?, maxPerUser?, passwordless?, challengeTtl? })`: `'required'`, `'required'`, `'none'`, `10`, `true` and `'5m'` by default. See [Passkeys](/auth/passkeys). |
| `@dotpress/auth/oauth` | `createOAuth({ providers, redirectBaseUrl, signUp?, linking?, storeTokens? })`: `true`, `'explicit'` (or `'verified_email'`) and `false` by default. Providers: `createGoogleProvider({ clientId, clientSecret, scopes?, fetch? })`, `createGitHubProvider({ clientId, clientSecret, scopes?, fetch? })`, `createMicrosoftProvider({ clientId, clientSecret, tenant?, scopes?, fetch? })` (`tenant`: `'common'`), `createAppleProvider({ clientId, teamId, keyId, privateKey, scopes?, fetch? })`, `createOidcProvider({ id, issuer, clientId, clientSecret?, scopes?, trustEmailVerified?, fetch? })` and `createOAuth2Provider({ id, authorizationEndpoint, tokenEndpoint, clientId, clientSecret?, scopes, profile, fetch? })`. See [Providers](/auth/oauth#providers). |
| `@dotpress/auth/sso` | `createSso({ baseUrl, resolveUser, connections \| findConnection, discover?, trustIdpMfa?, replayStore?, protocols?, fetch? })`: `trustIdpMfa` `false`; `replayStore` required with SAML. Connections: `{ id, protocol: 'oidc', issuer, clientId, clientSecret, scopes?, trustEmail?, enabled }` (`scopes`: `openid email profile`; `trustEmail`: `false`, an absent `email_verified` claim counts as verified with `true`), or `{ id, protocol: 'saml', idpEntityId, idpSsoUrl, idpCertificates, signRequests?, wantAssertionsSigned?, allowIdpInitiated?, trustEmail?, enabled }` (`wantAssertionsSigned`: `true`, `trustEmail`: `false`). `ssoRejected(reason)`. See [Enterprise SSO](/auth/sso). |
| `@dotpress/auth/saml` | `createSamlProtocol({ signingKey?, signingCertificate?, clockSkew? })` (`clockSkew`: `'2m'`), for `createSso({ protocols })`; Node.js only. See [SAML](/auth/sso#saml). |
| `@dotpress/auth/testing` | `createMemoryDataProvider({ users? })`: a data provider in memory with every store, its data under `tables` and its recorded events under `events`. `createMessageOutbox()`: a `messages.send` that keeps the `messages`, with `last(type, to?)`. `generateTotp(secret, at?, { digits?, period? })`: the code of an authenticator app. `createVirtualAuthenticator({ rpId, origin, userVerification?, backedUp? })`: a WebAuthn authenticator for the passkeys. `createFakeOidcProvider({ issuer?, clientSecret? })`: an OpenID Connect provider in memory for OAuth and SSO, with `fetch`, `authorize()` and `setUnavailable()`. |
| `@dotpress/auth/conformance` | `describeDataProvider({ create, reset?, name?, features?, seedUser? })`: a Vitest suite that checks a data provider against its contract. `features` lists the stores and methods (`sessions`, `users`, `tokens`, `mfa`, `trustedDevices`, `passkeys`, `identities`, `transaction`, `recordEvent`, `isSessionRevoked`, `updatePasswordHash`): `true` requires and tests one, `false` skips it, and one left out is tested when defined. `seedUser({ email, status? })` creates the users that the tables with foreign keys need, with the given account status, and returns `{ userId }`. See [Conformance](/auth/data-provider#conformance). |

## Events

`onEvent` and `recordEvent` receive an `AuthEvent`, with `type`, `occurredAt`, and `userId`, `sessionId` and `meta` when they apply: `login.succeeded`, `login.failed`, `login.locked`, `password.rehashed`, `session.created`, `session.revoked`, `session.revoked_all`, `session.token_reuse_detected`, `session.step_up`, `user.signed_up`, `user.email_verified`, `user.email_change_requested`, `user.email_changed`, `password.reset_requested`, `password.reset`, `password.changed`, `magic_link.requested`, `mfa.challenge_created`, `mfa.succeeded`, `mfa.failed`, `mfa.factor_added`, `mfa.factor_removed`, `mfa.primary_changed`, `mfa.recovery_code_used`, `mfa.recovery_codes_regenerated`, `trusted_device.created`, `trusted_device.revoked`, `passkey.registered`, `passkey.removed`, `passkey.counter_invalid`, `identity.linked`, `identity.unlinked`, `sso.login_succeeded` and `sso.login_failed`. See [Events](/auth/events) for their fields.

## AuthSession

`ctx.auth`, the data of the access token:

| Field | Claim | Description |
| --- | --- | --- |
| `userId` | `sub` | The user. |
| `accessTokenId` | `jti` | The access token. |
| `sessionId` | `sid` | The session: the `sessionId` of its refresh tokens. |
| `clientId` | `client_id` | The client, with the `clients` setting. |
| `username` | `username` | With `usernameClaim: true` only. |
| `roles` | — | The roles of the user. |
| `method` | `auth_method` | How the session started. |
| `amr` | `amr` | Authentication method references. |
| `authTime` | `auth_time` | The start of the session. |
| `actor` | `act` | The staff member of an impersonation. |
| `session` | — | The record of the session, with the sessions store. |
| `claims` | — | Every claim of the token. |

Access tokens follow RFC 9068: `typ: at+jwt`, RS256, and the `iss`, `aud`, `sub`, `jti`, `iat`, `exp` and `auth_time` claims. `auth_time` is the start of the session.

## DataProvider

```ts
interface DataProvider {
  storeRefreshToken(payload: {
    tokenHash: string // SHA-256 of the token: the token itself is never given
    userId: string
    accessTokenId: string // the access token issued with it
    sessionId: string // the session
    expiresAt: Date
  }): Promise<void>
  findRefreshToken(tokenHash: string): Promise<
    | {
        userId: string
        accessTokenId: string
        sessionId?: string | null // missing for tokens stored by Dotpress 1
        expiresAt: Date
        isUsed: boolean
        usedAt?: Date | null
        revokedAt?: Date | null
      }
    | undefined
  >
  markRefreshTokenAsUsed(tokenHash: string, usedAt: Date): Promise<void>
  revokeUserTokens(userId: string): Promise<void> // every session of a user
  revokeSessionTokens(sessionId: string): Promise<void> // one session
  findUserById(userId: string): Promise<AuthUser | undefined> // undefined for deleted or disabled accounts; returned as is by /auth/me
  findUserIdentifiers(username: string): Promise<
    { userId: string; passwordHash: string | null; role?: string; status?: 'active' | 'unverified' | 'suspended' | 'disabled' } | undefined
  >
  isSessionRevoked?(sessionId: string): Promise<boolean> // optional: immediate revocation, checked on every request
  updatePasswordHash?(userId: string, passwordHash: string, previousHash: string): Promise<void> // optional: hash upgrade, compare-and-set
  transaction?<T>(fn: (provider: DataProvider) => Promise<T>): Promise<T> // optional: atomic steps
  recordEvent?(event: AuthEvent): Promise<void> // optional: audit log, outbox
  users?: UserStore // optional: accounts, see the stores
  sessions?: SessionStore // optional: session records
  tokens?: VerificationTokenStore // optional: single-use tokens of the links and the codes
  mfa?: MfaStore // optional: second factors and recovery codes
  trustedDevices?: TrustedDeviceStore // optional: devices that skip the second factor
  passkeys?: PasskeyStore // optional: passkeys
  identities?: IdentityStore // optional: OAuth and SSO provider accounts
}
```

`isUsed` can be derived from `usedAt`. Refresh tokens are 128 random bytes; only their hash is stored. See [Data provider](/auth/data-provider).

`sessionId` is always given to `storeRefreshToken()`. It can be missing from a token returned by `findRefreshToken()` only for tokens stored by Dotpress 1, before sessions: such a token is accepted, and its rotation starts a session. A logout or a reuse with it revokes every session of the user, since its own session cannot be singled out.

`transaction(fn)` runs `fn` in a database transaction, with a data provider bound to it: Dotpress runs the steps that write several records (login, refresh token rotation, logout, revocations) through it, and makes every call of the step, `recordEvent()` included, on the provider it receives. `recordEvent(event)` stores an [event](/auth/events) in that transaction; an error fails the step.

`sessions` stores a record per session: `create(session)`, `find(sessionId)`, `listByUser(userId)` (active ones, newest first), `update(sessionId, changes)` (the given fields only), `revoke(sessionId, reason, at)` (`true` when it was active; atomic) and `revokeByUser(userId, reason, at, { exceptSessionId? })` (the ids revoked; atomic). See [The sessions store](/auth/sessions#the-sessions-store).

`users`, `tokens`, `mfa`, `trustedDevices`, `passkeys` and `identities`: see [The stores](/auth/data-provider#the-stores).
