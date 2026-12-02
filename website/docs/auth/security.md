# Security checklist

`@dotpress/auth` is secure by default: rotating refresh tokens, short-lived access tokens, rate-limited logins and account routes, `httpOnly` cookies checked against cross-site requests. Some decisions remain yours. Check this list before going to production.

## Keys and tokens

- [ ] The private key is stored in a secret manager, never in the repository or an image. [Keys](./keys#store-them)
- [ ] Each environment has its own key pair, and its own `issuer`. [Keys](./keys#store-them)
- [ ] The keys are rotated on a schedule, and you know how to rotate them after a leak. [Rotation](./keys#rotate-them)
- [ ] `accessTokenTTL` stays short: 15 minutes by default. [Access tokens](./sessions#access-tokens)
- [ ] `refreshTokenReuseInterval` stays short: a stolen refresh token used within it goes undetected. [Rotation](./sessions#refresh-token-rotation)
- [ ] The username is not written in the tokens, unless needed (`usernameClaim`). [Access tokens](./sessions#access-tokens)
- [ ] The `secrets` keys are stored like the private key, and a key is removed only once nothing it protects is needed. [The secrets keys](./keys#the-secrets-keys)

## Browsers

- [ ] Browser applications use the cookie mode with `accessTokenInCookie`: no token is readable by the JavaScript of the page. [Cookie mode](./cookies)
- [ ] The API is served over HTTPS only, and the cookies stay `secure`. [Cookies](./cookies#the-cookies)
- [ ] CORS lists the trusted origins explicitly, without `'*'` or a function accepting any origin: in cookie mode, they are the origins allowed to log in and to send the cookies. [CORS](/routing/http-options#cors)
- [ ] No `GET` route changes data: they are not checked against cross-site requests. [CSRF](./cookies#protection-against-cross-site-request-forgery)
- [ ] The pages that receive `?challenge=` or `?code=` from a redirect flow remove it from the URL (`history.replaceState()`). [Social login](./oauth#login)
- [ ] Mobile applications keep their tokens in the secure storage of the platform (Keychain, Keystore), never in plain files.

## Sessions

- [ ] Every session is revoked when a password is changed or reset, and when an account is disabled. [Password change](./sessions#revoke-every-session-after-a-password-change)
- [ ] `findUserById()` returns `undefined` for deleted, disabled and banned accounts. [Data provider](./data-provider#the-methods)
- [ ] `findUserById()` returns no secret: `GET /auth/me` and `POST /auth/restore` return it as is. [Data provider](./data-provider#the-methods)
- [ ] Privileged applications (backoffice) have an absolute session timeout. [Session lifetimes](./sessions#session-lifetimes)
- [ ] Sensitive applications reject the tokens of a revoked session at once, with `isSessionRevoked`. [Revocation](./sessions#immediate-revocation)
- [ ] `onRefreshTokenReuse` raises an alert: a reused refresh token means a stolen session. [Rotation](./sessions#refresh-token-rotation)
- [ ] With the `sessions` store, users see their sessions and end the ones they do not recognize. [The sessions store](./sessions#the-sessions-store)
- [ ] Sensitive routes require a recent authentication or a recent second factor (`requireRecentAuth()`, `requireMfa({ maxAge })`), and refuse impersonations (`forbidImpersonation`). The factor and passkey routes of the auth already ask a recent second factor of the users who have one. [Guards](./protecting-routes#guards)

## Passwords and logins

- [ ] Passwords are long (12 characters or more), without composition rules, and checked against known leaks. [Policy](./passwords#password-policy)
- [ ] The schemas of your own sign-up and password change routes reject passwords over 72 bytes (`isPasswordTooLong`); the routes of the auth apply the policy. [72-byte limit](./passwords#the-72-byte-limit-of-bcrypt)
- [ ] The cost of the hasher (`password.hasher`) is measured on your servers, and matches your stored hashes. [Hashers](./passwords#hashers)
- [ ] `updatePasswordHash()` stores the new hash only while the stored one is `previousHash` (compare-and-set). [Upgrading the hashes](./passwords#upgrading-the-hashes)
- [ ] With several instances, the rate limits use a shared store. [Shared store](./passwords#a-shared-store)
- [ ] Behind a proxy, the adapter reads the client IP address from the proxy headers (`trust proxy`, `trustProxy`, `getIp`): otherwise every client shares one IP counter, one client can make the link, code and callback routes answer `429` for everyone, and the auth logs a warning at the first such request and an error at each `429`. [Proxy](./passwords#brute-force-protection)
- [ ] `rateLimits.login.ip` is set when one client trying many accounts is a threat: it is off by default. [Brute force protection](./passwords#brute-force-protection)
- [ ] Your own sign-up and password reset routes answer the same way whether the account exists or not, as the routes of the auth do. [Enumeration](./passwords#account-enumeration)
- [ ] `signUp.autoLogin` is `false` when the list of your users must stay private: its answer tells whether an address has an account. It defaults to `true` without `emailVerification`. [Sign-up](./sign-up#starting-a-session)

## Accounts and links

- [ ] `redirects.allowed` lists the pages of your apps only. [Redirects](./messages#redirects)
- [ ] Password logins of unverified accounts are refused when the app relies on the address (`emailVerification.required`). [Verification](./email-verification#verification)
- [ ] The sign-up page sends a PKCE `codeChallenge`, and the verification page its `codeVerifier`, or asks the password when it has no verifier or gets `INVALID_CODE_VERIFIER`: a link opened without either removes the password, which may be the one of someone who signed up with the address of another, and the page offers a password reset (`passwordRemoved`). [Binding the link to the browser](./email-verification#binding-the-link-to-the-browser)
- [ ] The page of an email change link logs the user in before it confirms: the confirmation needs a session of the user who asked it. [Email change](./email-verification#email-change)
- [ ] The `account_claimed` message is sent: it tells the owner of an address that what was set on the account before the proof (password, passkeys, linked accounts, factors) was removed. [Unverified accounts](./magic-link#unverified-accounts)
- [ ] Magic links requested from a client that can keep a secret are bound to it with PKCE (`codeChallenge`): the server does not require it. [Binding the link to a device](./magic-link#binding-the-link-to-a-device)
- [ ] `handoff.pkce` stays `'required'`. [Handoff codes](./magic-link#handoff-codes)
- [ ] With `messages.timing: 'after_commit'`, the failures of `messages.send` are monitored: the routes that answer the same for every address only log them. [Timing](./messages#timing)

## Multi-factor authentication

- [ ] Privileged users must pass a second factor (`mfa.required: 'always'`, or a function). [MFA](./mfa)
- [ ] Recovery codes are on (`mfa.recoveryCodes`), so that a lost device does not lock a user out. [Factors](./mfa#factors)
- [ ] The lifetime of the trusted devices (`mfa.trustedDevices.ttl`) suits the risk of the app. [Trusted devices](./mfa#trusted-devices)
- [ ] With SMS codes, `mfa.sms.allow` accepts only the countries you serve. [Factors](./mfa#factors)
- [ ] Server code that manages the factors or the passkeys of a user for an admin passes `mfaVerifiedAt` only after checking the admin. [Services](./mfa#services)

## Passkeys

- [ ] `rpId` and `origins` name your domains only, and `userVerification` stays `'required'`, so that a passkey counts as two factors. [Passkeys](./passkeys)
- [ ] With `attestation: 'direct'`, the app checks the AAGUIDs it accepts: no policy applies by default. [Passkeys](./passkeys)
- [ ] The `passkey.counter_invalid` event raises an alert: a cloned passkey. [Cloned passkeys](./passkeys#cloned-passkeys)

## Social login

- [ ] `linking` stays `'explicit'` unless every provider verifies the addresses it gives: `'verified_email'` also gives an unverified account to whoever proves its address. [Linking](./oauth#linking)
- [ ] The tokens of the providers are kept (`storeTokens`) only when the app calls their APIs. [Provider tokens](./oauth#provider-tokens)

## Enterprise SSO

- [ ] `resolveUser` trusts an address only when the IdP verified it (`profile.emailVerified`) and for the domains its connection owns, and rejects the others with `ssoRejected()`. [Resolving the user](./sso#resolving-the-user)
- [ ] A tenant proves the ownership of a domain before its connection is trusted for it. [Resolving the user](./sso#resolving-the-user)
- [ ] `trustEmail` is on only for the IdPs that verify the addresses they send: SAML, and OpenID Connect without an `email_verified` claim. [SAML](./sso#saml), [OpenID Connect](./sso#openid-connect)
- [ ] When the tenants enter the issuers of their IdPs, `createSso({ fetch })` refuses private, loopback and link-local addresses. [Issuers chosen by the tenants](./sso#issuers-chosen-by-the-tenants)
- [ ] The domains that log in with their IdP are enforced (`enforced: true`), so that no password, link or social login opens a new session for them, and the sessions opened before the enforcement are revoked. [Enforcement](./sso#discovery-and-enforcement)
- [ ] `trustIdpMfa` is on only for IdPs that enforce their MFA. [MFA of the IdP](./sso#mfa-of-the-idp)
- [ ] SAML IdP-initiated logins stay off unless a tenant needs them. [IdP-initiated logins](./sso#idp-initiated-logins)
- [ ] With SAML, `replayStore` is shared by the instances, and keeps each ID until its end: not the memory store of the rate limits, whose counters could evict the IDs. [Replays](./sso#replays)
- [ ] The certificates of the IdPs are rotated with both in `idpCertificates` during the switch. [Certificate rotation](./sso#certificate-rotation)

## Authorization

- [ ] Every route reading or changing a resource checks that the user may access **this** resource, not only that a user is logged in. [Authorization](./protecting-routes#authentication-is-not-authorization)
- [ ] Response schemas list the returned fields: password hashes and internal fields never reach the client. [Validation](/routing/validation#validating-the-response)
- [ ] The routes of a backoffice require its client and a role (`requireClient()`, `requireRole()`). [Clients](./clients)

## The app

- [ ] `exposeErrors` is disabled in production. [Errors](/routing/errors#details-in-development)
- [ ] Unexpected errors are reported (`onError`), and login failures are logged (`onLoginFailed`). [Login events](./passwords#login-events)
- [ ] Dependencies are kept up to date, and the security advisories of Dotpress are followed: see the [security policy](https://github.com/dotpressjs/dotpress/security/policy).
