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
| `messages` | — | `{ send(message, { provider, locale, meta }), timing?, channels? }`: delivery of the messages of the account features, or `createAuthMessages()`. See [Messages and links](/auth/messages). |
| `links` | — | `{ baseUrl, paths?, build? }`: the URLs of the links of the messages. |
| `redirects` | — | `{ allowed }`: the URLs accepted for `redirectTo`. |
| `signUp` | off | `true`, or `{ mode?, schema?, autoLogin? }`. See [Sign-up](/auth/sign-up). |
| `emailVerification` | off | `true`, or `{ required?, ttl?, autoLogin? }`. See [Email verification](/auth/email-verification). |
| `passwordReset` | off | `true`, or `{ ttl?, revokeSessions?, autoLogin? }`. See [Password reset](/auth/password-reset). |
| `emailChange` | off | `true`, or `{ ttl?, notifyOldAddress?, revokeSessions? }`. See [Email change](/auth/email-verification#email-change). |
| `magicLink` | off | `true`, or `{ ttl?, signUp? }`. See [Magic link](/auth/magic-link). |
| `handoff` | off | `true`, or `{ ttl?, pkce? }`: `POST /auth/token`. See [Handoff codes](/auth/magic-link#handoff-codes). |
| `mfa` | off | `{ required?, totp?, email?, sms?, recoveryCodes?, trustedDevices?, maxFactors?, challenge? }`. See [Multi-factor authentication](/auth/mfa). |
| `passkeys` | off | `createPasskeys({ rpName, rpId, origins, … })` of `@dotpress/auth/passkeys`. See [Passkeys](/auth/passkeys). |
| `oauth` | off | `createOAuth({ providers, redirectBaseUrl, signUp?, linking?, storeTokens? })` of `@dotpress/auth/oauth`; needs `secrets.keys` and `redirects.allowed`. See [Social login](/auth/oauth). |
| `sso` | off | `createSso({ baseUrl, resolveUser, connections \| findConnection, discover?, trustIdpMfa?, replayStore?, protocols?, fetch? })` of `@dotpress/auth/sso`, with `createSamlProtocol()` of `@dotpress/auth/saml` for SAML; needs `secrets.keys`, `redirects.allowed` and a replay store (`replayStore` or `rateLimits`). See [Enterprise SSO](/auth/sso). |
| `clients` | — | `{ allowed, required?, isUserRoleAllowed?({ userId, role, clientId }), sessions? }`: see [Clients](/auth/clients). |
| `cookies` | disabled | The cookie mode: see [Cookie settings](#cookie-settings). |
| `rateLimits` | enabled, in memory | `{ store?, login?, signUp?, emailRequests?, tokenChecks?, stepUp?, mfa?, passkeys?, oauth?, sso? }`, or `false`. `login`: `usernameAndIp` (5 per minute), `username` (100 per hour), `ip` (off); `signUp.ip` (5 per hour); `emailRequests`: `email` (3 per hour), `ip` (10 per hour); `tokenChecks.ip` (10 per 15 minutes); `stepUp.user` (10 failures per 15 minutes); `mfa.sendCode` (5 codes per 15 minutes per user); `passkeys.ip` (30 login challenges per 15 minutes); `oauth.ip` (30 flows started per 15 minutes); `sso.ip` (30 SSO flows started and discoveries per 15 minutes). Each a `{ max, window, count? }`, a list of them, or `false`. See [Brute force protection](/auth/passwords#brute-force-protection). |
| `beforeLogin` | — | `({ username, clientId, ipAddress, req }) => …`, after the rate limits and before the password check. Return an `HttpError` to reject the attempt. |
| `onLoginSuccess` | — | Called with `{ userId, username, clientId, ipAddress }`. |
| `onLoginFailed` | — | Called with `{ username, errorType, clientId, ipAddress }`. `errorType`: `invalid_username`, `invalid_password`, `invalid_role`, `too_many_attempts`, `account_suspended`, `account_disabled`, `email_not_verified` or `sso_required`. |
| `password.hasher` | `createBcryptHasher()` (cost 12) | Hashes new passwords, and the dummy hash compared for unknown users. See [Hashers](/auth/passwords#hashers). |
| `password.legacyHashers` | `[]` | Hashers that only verify existing hashes, upgraded at login. |
| `password.policy` | `{ minLength: 8, maxLength: 128, forbidIdentifier: true }` | Rules of `auth.passwords.check()`, plus an optional `isCompromised(password)`. See [Password policy](/auth/passwords#password-policy). |
| `password.changeRequiresMfa` | `true` | With `mfa`: a user with factors changes the password within 10 minutes of a second factor (`403 MFA_REQUIRED`). |
| `secrets.keys` | — | `[{ id, key }]`: 32-byte keys in base64 (`openssl rand -base64 32`), the first one active. They encrypt the secrets that the features store. |
| `onEvent` | — | Called with each [event](/auth/events) after its step. Errors are logged and ignored. |
| `usernameClaim` | `false` | Writes the `username` claim in the access tokens. |
| `getUserRoles` | `user.roles`, or `user.role` | The roles checked by `requireRole()`. |
| `refreshTokenReuseInterval` | `'10s'` | Delay after its first use during which a refresh token presented again gets a new pair in the same session. `0` disables it. |
| `onRefreshTokenReuse` | — | Called with `{ userId, sessionId, accessTokenId }` when a session is revoked because a used refresh token came back. |

The durations are [`Duration` values](/concepts/options#durations), rounded to the second: a number of seconds, or a string like `'15m'` or `'14d'`. Invalid or unknown settings make `createAuth()` throw; a missing `issuer`, a `publicKey` that does not match the `privateKey`, or a PKCS#1 key make the app fail at startup, with an explicit message.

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
| `trustedDeviceName` | `__Secure-dotpress_trusted_device` | Name of the [trusted device](/auth/mfa#trusted-devices) cookie, with the path of the refresh token cookie. |

See [Cookie mode and CSRF](/auth/cookies).

## authPlugin()

```ts
authPlugin(auth, { prefix: '/auth', routes: true, jwks: false })
```

| Option | Default | Description |
| --- | --- | --- |
| `prefix` | `'/auth'` | Prefix of the routes. |
| `routes` | `true` | `false` keeps only the authentication of the requests. An object turns routes off by name, to replace them with routes of the app: `{ passkeyLogin: false }` (`POST /passkeys/login/options` and `/passkeys/login`), `{ passkeys: false }` (registration, list, rename, removal), `{ oauth: false }` (`/oauth/:provider/start`, `/callback` and `/link`), `{ identities: false }` (`GET /identities`, `DELETE /identities/:id`), `{ ssoDiscover: false }` (`POST /sso/discover`), `{ sso: false }` (`/sso/:connectionId/start`, the callbacks and the SAML metadata)… |
| `jwks` | `false` | Publishes the public keys at `GET /.well-known/jwks.json`, cached 5 minutes. |

The plugin is named `auth`, provides `ctx.user` and `ctx.auth`, and declares the `bearerAuth` security scheme (`AUTH_SECURITY_SCHEMES`) for OpenAPI.

### Routes

| Route | Body | Response |
| --- | --- | --- |
| `POST /auth/login` | `{ username, password, clientId?, mode?, trustedDeviceToken? }` | `status: 'authenticated'`, the tokens (see below), `userId`, `expiresIn`, `expiresAt`, `sessionExpiresAt?`; or `status: 'mfa_required'`, `challengeToken`, `expiresAt`, `factors`, `recoveryCode` with [`mfa`](/auth/mfa#login) |
| `POST /auth/refresh` | `{ accessToken, refreshToken }`, or cookies | A new pair, same fields |
| `GET /auth/me` | — | The user (`AuthUser`) |
| `POST /auth/restore` | — (cookies) | `userId`, `user`, `expiresIn`, `expiresAt`, `sessionExpiresAt?`. Requires `cookies.accessTokenInCookie`. |
| `POST /auth/logout` | `{ refreshToken?, scope? }` | `200`, and the cookies cleared |
| `GET /auth/sessions` | — | The active sessions of the user. With the sessions store. |
| `DELETE /auth/sessions/:sessionId` | — | `{ success }`. With the sessions store. |
| `POST /auth/sessions/revoke-others` | — | `{ success }`. With the sessions store. |
| `POST /auth/sign-up` | `{ email, password, ...schema, redirectTo?, mode? }` | `202 { status }`, or a session with `signUp.autoLogin`. See [Sign-up](/auth/sign-up). |
| `POST /auth/email/verify`, `POST /auth/email/resend` | `{ token, mode? }`, `{ email, redirectTo? }` | See [Email verification](/auth/email-verification). |
| `POST /auth/password/forgot`, `POST /auth/password/reset` | `{ email, redirectTo? }`, `{ token, password, mode? }` | See [Password reset](/auth/password-reset). |
| `POST /auth/password/change` | `{ currentPassword, newPassword }` | With `users.setPasswordHash()`. See [Password change](/auth/password-reset#change). |
| `POST /auth/email/change`, `POST /auth/email/change/confirm` | `{ newEmail, currentPassword?, redirectTo? }`, `{ token }` | See [Email change](/auth/email-verification#email-change). |
| `POST /auth/magic-link`, `POST /auth/magic-link/verify` | `{ email, redirectTo?, codeChallenge?, clientId? }`, `{ token, codeVerifier?, mode? }` | `202 { status: 'accepted' }`; the answer of a login. See [Magic link](/auth/magic-link). |
| `POST /auth/token` | `{ code, codeVerifier?, mode?, trustedDeviceToken? }` | The answer of a login. See [Handoff codes](/auth/magic-link#handoff-codes). |
| `POST /auth/mfa/send`, `POST /auth/mfa/verify` | `{ challengeToken, factorId? }`, `{ challengeToken, method, code, factorId?, rememberDevice?, mode? }` | `{ factorId, expiresAt }`; the answer of a login. See [Multi-factor authentication](/auth/mfa). |
| `GET`, `POST /auth/mfa/factors`, `POST /auth/mfa/factors/:id/confirm`, `POST /auth/mfa/factors/:id/primary`, `DELETE /auth/mfa/factors/:id`, `POST /auth/mfa/recovery-codes` | — | See [Factors](/auth/mfa#factors). |
| `GET /auth/trusted-devices`, `DELETE /auth/trusted-devices/:id`, `DELETE /auth/trusted-devices` | — | With `mfa.trustedDevices`. See [Trusted devices](/auth/mfa#trusted-devices). |
| `POST /auth/step-up/send`, `POST /auth/step-up` | `{ factorId? }`, `{ method, password?, code?, response?, factorId?, challengeToken?, mode? }` | See [Step-up](/auth/step-up). |
| `POST /auth/mfa/passkey/options`, `POST /auth/step-up/passkey/options` | `{ challengeToken }`, — | With `mfa` and `passkeys`. See [Passkeys](/auth/passkeys#second-factor). |
| `POST /auth/passkeys/login/options`, `POST /auth/passkeys/login` | —, `{ challengeToken, response, mode?, trustedDeviceToken? }` | With `passkeys.passwordless`. See [Passkeys](/auth/passkeys#login). |
| `POST /auth/passkeys/registration/options`, `POST /auth/passkeys/registration`, `GET /auth/passkeys`, `PATCH /auth/passkeys/:id`, `DELETE /auth/passkeys/:id` | —, `{ challengeToken, response, name? }`, —, `{ name }`, — | With `passkeys`. See [Managing the passkeys](/auth/passkeys#managing-the-passkeys). |
| `GET /auth/oauth/:provider/start`, `GET`, `POST /auth/oauth/:provider/callback` | `?redirectTo&mode&codeChallenge`, the parameters of the provider | `302` to the provider, `302` to `redirectTo` with the cookies, `?challenge=`, `?code=`, `?linked=` or `?error=`. With `oauth`; `POST` for the `form_post` providers. See [Social login](/auth/oauth#login). |
| `POST /auth/oauth/:provider/link`, `GET /auth/identities`, `DELETE /auth/identities/:id` | `{ redirectTo? }`, —, — | `{ url }`, `{ identities }`, `{ status: 'removed' }`. With `oauth`. See [Linking](/auth/oauth#linking). |
| `POST /auth/sso/discover` | `{ email }` | `{ connectionId, enforced }` or `{ connectionId: null }`. With `sso.discover`. See [Discovery and enforcement](/auth/sso#discovery-and-enforcement). |
| `GET /auth/sso/:connectionId/start`, `GET /auth/sso/:connectionId/oidc/callback`, `POST /auth/sso/:connectionId/saml/acs`, `GET /auth/sso/:connectionId/saml/metadata` | `?redirectTo&mode&codeChallenge`, the parameters of the IdP, the form of the IdP, — | `302` to the IdP; `302` (OIDC) or `303` (SAML) to `redirectTo` with the cookies, `?challenge=`, `?code=` or `?error=`; the SAML metadata. With `sso`. See [Enterprise SSO](/auth/sso#login). |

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
| `401` | `COOKIES_NOT_ENABLED`, `ACCESS_TOKEN_NOT_IN_COOKIE` | `/auth/restore` without the cookie mode, or without `accessTokenInCookie` |
| `401` | `NO_REFRESH_TOKEN`, `NO_ACCESS_TOKEN` | `/auth/restore` without one of the cookies |
| `403` | `CROSS_ORIGIN_REQUEST` | A cookie request from an untrusted origin, on `/auth/refresh`, `/auth/restore` or `/auth/logout` |
| `401` | `UNAUTHORIZED` | `/auth/logout` with `scope: 'all'`, without a valid access token or an active refresh token |
| `403` | `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` | Valid credentials, account suspended, or disabled |
| `403` | `REAUTHENTICATION_REQUIRED` | `requireRecentAuth()`, with `data: { maxAgeSeconds, methods }` |
| `403` | `MFA_REQUIRED` | `requireMfa()`, with `data.maxAgeSeconds` when given |
| `403` | `IMPERSONATION_FORBIDDEN` | `forbidImpersonation` |
| `404` | `SESSION_NOT_FOUND` | `DELETE /auth/sessions/:sessionId` of an unknown session, or of another user |
| `403` | `EMAIL_NOT_VERIFIED` | Valid password, unverified account, with `emailVerification.required` |
| `400` | `WEAK_PASSWORD` | A new password against the policy, with `data.rule` |
| `403` | `SIGN_UP_DISABLED` | `signUp.mode: 'closed'` |
| `400` | `SIGN_UP_REJECTED` | `signUpRejected(reason)` thrown by `users.create()`, with `data.reason` |
| `400` | `INVALID_TOKEN` | An unknown, expired or used link |
| `401` | `INVALID_PASSWORD` | Wrong current password (password or email change) |
| `409` | `PASSWORD_NOT_SET` | Password change of an account without password |
| `409` | `EMAIL_TAKEN` | Email change confirmed after another account took the address |
| `429` | `TOO_MANY_REQUESTS` | Over a rate limit other than login, with `Retry-After` and `data.retryAfterSeconds` |
| `503` | `PROVIDER_UNAVAILABLE` | A message that cannot be delivered (email change), or an OAuth provider or OpenID Connect IdP that does not answer |
| `400` | `INVALID_CODE_VERIFIER` | A PKCE `codeVerifier` missing or wrong (magic link, handoff code) |
| `400` | `CODE_CHALLENGE_REQUIRED` | `auth.handoff.issue()` without `codeChallenge`, with `handoff.pkce: 'required'` |
| `403` | `SESSION_REJECTED` | `beforeSession` returned `{ reject: reason }`, with `data.reason` |
| `401` | `INVALID_MFA_CHALLENGE` | An unknown, expired, used or exhausted challenge of `/auth/mfa/send` or `/auth/mfa/verify` |
| `400` | `INVALID_CODE` | A wrong code of a second factor |
| `403` | `MFA_ENROLLMENT_REQUIRED` | `mfa.required` asks a second factor of a user without factor nor verified address |
| `404` | `MFA_FACTOR_NOT_FOUND` | An unknown factor, or a factor type not enabled |
| `409` | `MFA_FACTOR_LIMIT_REACHED`, `MFA_FACTOR_ALREADY_ENROLLED`, `MFA_FACTOR_NOT_VERIFIED`, `MFA_NOT_ENABLED` | `mfa.maxFactors` reached, a factor of the same type, a pending factor made primary, recovery codes without factor |
| `401` | `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID` | An invalid passkey response or an unknown, expired or used challenge; a cloned passkey |
| `404` | `PASSKEY_NOT_FOUND` | An unknown passkey, or a user without passkey |
| `409` | `PASSKEY_ALREADY_REGISTERED`, `PASSKEY_LIMIT_REACHED`, `LAST_LOGIN_METHOD` | A passkey already stored, `passkeys.maxPerUser` reached, the last way to log in of an account (no password, no other passkey nor identity) |
| `400` | `OAUTH_STATE_INVALID` | A missing, expired or foreign OAuth state cookie |
| `401` | `OAUTH_FAILED` | A refused consent, or an invalid answer of the provider |
| `403` | `OAUTH_EMAIL_NOT_VERIFIED` | A new provider account without verified address |
| `409` | `ACCOUNT_LINK_REQUIRED`, `IDENTITY_ALREADY_LINKED` | An account uses the address of the provider account, with `oauth.linking: 'explicit'`; the provider account is linked to another user |
| `404` | `IDENTITY_NOT_FOUND` | An unknown identity, or an identity of another user |
| `404` | `SSO_NOT_CONFIGURED` | An unknown or disabled SSO connection |
| `401` | `SSO_ASSERTION_INVALID` | An invalid answer of the IdP (signature, issuer, audience, expiration, request, replay) |
| `403` | `SSO_REJECTED` | `ssoRejected(reason)` thrown by `resolveUser`, or an IdP account linked to another user, with `data.reason` |
| `403` | `SSO_REQUIRED` | Another way in for an address whose domain enforces SSO, with `data.connectionId` |

Outside the routes, the service throws an `AuthError` whose `code` is `INVALID_ACCESS_TOKEN`, `INVALID_REFRESH_TOKEN`, `EXPIRED_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSED` or `SESSION_REVOKED`.

## Guards

| Middleware | Answers | Guarantees |
| --- | --- | --- |
| `requireAuth` | `401` without user | `ctx.user: AuthUser`, `ctx.auth: AuthSession` |
| `requireRole(...roles)` | `401` without user, `403` without one of the roles | the same |
| `requireClient(...clientIds)` | `401` without user, `403` for a token of another client | the same |
| `requireRecentAuth({ maxAge })` | `403 REAUTHENTICATION_REQUIRED` beyond `maxAge` since the last authentication | the same |
| `requireMfa({ maxAge? })` | `403 MFA_REQUIRED` without MFA | the same |
| `requireAuthMethod(...methods)` | `403` for a session of another method | the same |
| `forbidImpersonation` | `403 IMPERSONATION_FORBIDDEN` for an impersonation | the same |

A `401` gets a `WWW-Authenticate: Bearer` header (RFC 6750), with `error="invalid_token"` when the request carried an expired, revoked or invalid token. See [Protecting routes](/auth/protecting-routes).

## The service

| Method | Description |
| --- | --- |
| `generateTokensForUser({ userId, username?, clientId?, method?, amr?, meta? })` | Generates and stores a token pair, starting a session. Returns the tokens and `sessionId`. |
| `refreshTokens({ accessToken, refreshToken })` | Rotates a pair. Returns the new pair, `userId` and `user`. |
| `verifyAccessToken(accessToken)` | Verifies a valid access token and its session (record or `isSessionRevoked`), and returns its `AuthSession`. |
| `revokeSession(refreshToken, { scope? })` | Revokes the session of a refresh token, or every session of the user with `scope: 'all'`. Returns `{ userId, sessionId }`, or `undefined` when nothing was revoked. |
| `revokeUserSessions(userId)` | Revokes every session of a user, on every device (reason `admin`): after a password change, or when an account is disabled. |
| `sessions.list(userId)`, `sessions.revoke(sessionId, reason?)`, `sessions.revokeAll(userId, reason?, { exceptSessionId? })` | The sessions of a user, and their revocation. `list` and `exceptSessionId` need the sessions store. |
| `sessions.markReauthenticated(sessionId, { amr })` | Records an authentication in a session, for `requireRecentAuth()` and `requireMfa()`. |
| `sessions.impersonate({ actorId, userId, absoluteTimeout, clientId?, meta? })`, `sessions.endImpersonation(sessionId)` | Impersonation sessions. See [Impersonation](/auth/sessions#impersonation). |
| `passwords.hash(password)` | Hash with the active hasher. The bcrypt hasher throws beyond 72 bytes. |
| `passwords.verify(password, hash)` | Verifies with the hasher that owns the hash; a missing hash (unknown user, account without password) is compared with a dummy one, in the same time, and gives `false`. |
| `passwords.needsRehash(hash)` | Whether a hash comes from a legacy hasher, or from the active one with other parameters. |
| `passwords.check(password, { email?, username? })` | `{ valid: true }`, or `{ valid: false, rule }` against the policy. |
| `passwords.change({ userId, currentPassword, newPassword, sessionId? })` | Changes a password and revokes the other sessions. See [Password change](/auth/password-reset#change). |
| `signUp.register()`, `emailVerification.resend()`, `emailVerification.verify()`, `passwordReset.request()`, `passwordReset.complete()`, `emailChange.request()`, `emailChange.confirm()`, `magicLink.request()`, `magicLink.verify()`, `handoff.issue()`, `handoff.exchange()` | The services of the account features, defined when the feature is on (and typed so). They throw an `AuthError`, never an HTTP error: the routes map its `code` to their error. A rejected login throws `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED`, `CLIENT_NOT_ALLOWED` (answered `401 INVALID_LOGIN`), `MFA_ENROLLMENT_REQUIRED`, or `SESSION_REJECTED` with the `reason` of `beforeSession` in `data`. A login that needs a second factor returns `{ status: 'mfa_required', challenge }`. |
| `mfa.challenge.send()`, `mfa.challenge.verify()`, `mfa.challenge.passkeyOptions()`, `mfa.factors.list()`, `mfa.factors.startEnrollment()`, `mfa.factors.confirm()`, `mfa.factors.setPrimary()`, `mfa.factors.remove()`, `mfa.recoveryCodes.regenerate()`, `stepUp.send()`, `stepUp.passkeyOptions()`, `stepUp.verify()`, `trustedDevices.list()`, `trustedDevices.revoke()`, `trustedDevices.revokeAll()` | With `mfa`. See [Multi-factor authentication](/auth/mfa) and [Step-up](/auth/step-up). |
| `passkeys.login.options()`, `passkeys.login.verify()`, `passkeys.registration.options()`, `passkeys.registration.verify()`, `passkeys.list()`, `passkeys.rename()`, `passkeys.remove()` | With `passkeys`. See [Passkeys](/auth/passkeys#services). |
| `oauth.start()`, `oauth.callback()`, `oauth.identities.list()`, `oauth.identities.unlink()` | With `oauth`. See [Social login](/auth/oauth#services). |
| `sso.discover()`, `sso.start()`, `sso.finish()`, `sso.metadata()` | With `sso`. See [Enterprise SSO](/auth/sso#services). |
| `setAuthCookies(res, tokens)`, `clearAuthCookies(res)` | Set or clear the cookies, in a route. |
| `isCookieAuthenticationAllowed(req)` | `Promise<boolean>`: the protection against cross-site requests of the plugin. |
| `getSessionExpiresAt(session)` | End of a session with an absolute timeout. |
| `getJwks()` | The public keys, as a JSON Web Key Set. |
| `getUserRoles(user)` | The roles of a user. |

`hashPassword(password, { hasher? })`, `createBcryptHasher({ rounds? })` and `isPasswordTooLong(password)` are also exported, without a service. `@dotpress/auth/argon2` exports `createArgon2idHasher()` and `hashPassword()` with argon2id by default (Node.js 24.7 or later).

`@dotpress/auth/testing` exports `createMemoryDataProvider({ users? })`, a data provider in memory for tests, with every store, `createMessageOutbox()`, a `messages.send` that keeps the messages, `generateTotp(secret, at?)`, the code of an authenticator app, `createVirtualAuthenticator({ rpId, origin })`, a WebAuthn authenticator for the passkeys, and `createFakeOidcProvider({ issuer?, clientSecret? })`, an OpenID Connect provider in memory for OAuth and SSO. `@dotpress/auth/conformance` exports `describeDataProvider({ create, reset?, name?, features?, seedUser? })`, a Vitest suite that checks your data provider against its contract: see [Conformance](/auth/data-provider#conformance). `@dotpress/auth/messages` exports `createAuthMessages({ mailer, sms?, templates?, timing? })`, the emails and the SMS of the auth with default templates: see [Messages and links](/auth/messages#with-createauthmessages).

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
  findUserById(userId: string): Promise<AuthUser | undefined> // undefined for deleted or disabled accounts
  findUserIdentifiers(username: string): Promise<
    { userId: string; passwordHash: string | null; role?: string; status?: 'active' | 'suspended' | 'disabled'; email?: string } | undefined
  >
  isSessionRevoked?(sessionId: string): Promise<boolean> // optional: immediate revocation
  updatePasswordHash?(userId: string, passwordHash: string): Promise<void> // optional: hash upgrade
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

`sessions` stores a record per session: `create(session)`, `find(sessionId)`, `listByUser(userId)` (active ones, newest first), `update(sessionId, changes)`, `revoke(sessionId, reason, at)` (`true` when it was active) and `revokeByUser(userId, reason, at, { exceptSessionId? })` (the ids revoked). See [The sessions store](/auth/sessions#the-sessions-store).

`users` and `tokens`: see [The stores](/auth/data-provider#the-stores).
