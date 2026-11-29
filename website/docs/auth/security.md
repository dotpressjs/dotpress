# Security checklist

`@dotpress/auth` is secure by default: rotating refresh tokens, short-lived access tokens, throttled logins, `httpOnly` cookies protected against CSRF. Some decisions remain yours. Check this list before going to production.

## Keys and tokens

- [ ] The private key is stored in a secret manager, never in the repository or an image. [Keys](./keys#store-them)
- [ ] Each environment has its own key pair, and its own `issuer`. [Keys](./keys#store-them)
- [ ] The keys are rotated on a schedule, and you know how to rotate them after a leak. [Rotation](./keys#rotate-them)
- [ ] `accessTokenTTL` stays short: 15 minutes by default. [Access tokens](./sessions#access-tokens)
- [ ] The username is not written in the tokens, unless needed (`usernameClaim`). [Access tokens](./sessions#access-tokens)
- [ ] The `secrets` keys are stored like the private key, and a key is removed only once nothing it protects is needed. [The secrets keys](./keys#the-secrets-keys)

## Browsers

- [ ] Browser applications use the cookie mode with `accessTokenInCookie`: no token is readable by the JavaScript of the page. [Cookie mode](./cookies)
- [ ] The API is served over HTTPS only, and the cookies stay `secure`. [Cookies](./cookies#the-cookies)
- [ ] CORS lists the trusted origins explicitly, without `'*'` or a function accepting any origin. [CORS](/routing/http-options#cors)
- [ ] No `GET` route changes data: they are not checked against cross-site requests. [CSRF](./cookies#protection-against-cross-site-request-forgery)
- [ ] Mobile applications keep their tokens in the secure storage of the platform (Keychain, Keystore), never in plain files.

## Sessions

- [ ] Every session is revoked when a password is changed or reset, and when an account is disabled. [Password change](./sessions#revoke-every-session-after-a-password-change)
- [ ] `findUserById()` returns `undefined` for deleted, disabled and banned accounts. [Data provider](./data-provider#the-methods)
- [ ] Privileged applications (backoffice) have an absolute session timeout. [Session lifetimes](./sessions#session-lifetimes)
- [ ] Sensitive applications reject the tokens of a revoked session at once, with `isSessionRevoked`. [Revocation](./sessions#immediate-revocation)
- [ ] `onRefreshTokenReuse` raises an alert: a reused refresh token means a stolen session. [Rotation](./sessions#refresh-token-rotation)
- [ ] With the `sessions` store, users see their sessions and end the ones they do not recognize. [The sessions store](./sessions#the-sessions-store)
- [ ] Sensitive routes require a recent authentication or a recent second factor (`requireRecentAuth()`, `requireMfa({ maxAge })`), and refuse impersonations (`forbidImpersonation`). [Guards](./protecting-routes#guards)

## Passwords and logins

- [ ] Passwords are long (12 characters or more), without composition rules, and checked against known leaks. [Policy](./passwords#password-policy)
- [ ] The schemas of your own sign-up and password change routes reject passwords over 72 bytes (`isPasswordTooLong`); the routes of the auth apply the policy. [72-byte limit](./passwords#the-72-byte-limit-of-bcrypt)
- [ ] The cost of the hasher (`password.hasher`) is measured on your servers, and matches your stored hashes. [Hashers](./passwords#hashers)
- [ ] With several instances, the rate limits use a shared store. [Shared store](./passwords#a-shared-store)
- [ ] Behind a proxy, the server trusts the proxy headers, so that each client has its own IP address. [Proxy](./passwords#brute-force-protection)
- [ ] Your own sign-up and password reset routes answer the same way whether the account exists or not, as the routes of the auth do. [Enumeration](./passwords#account-enumeration)

## Accounts and links

- [ ] `redirects.allowed` lists the pages of your apps only. [Redirects](./messages#redirects)
- [ ] Password logins of unverified accounts are refused when the app relies on the address (`emailVerification.required`). [Verification](./email-verification#verification)
- [ ] Magic links requested from a client that can keep a secret are bound to it with PKCE (`codeChallenge`). [Binding the link to a device](./magic-link#binding-the-link-to-a-device)
- [ ] `handoff.pkce` stays `'required'`. [Handoff codes](./magic-link#handoff-codes)
- [ ] With `messages.timing: 'after_commit'`, the failures of `messages.send` are monitored: the routes that answer the same for every address only log them. [Timing](./messages#timing)

## Multi-factor authentication

- [ ] Privileged users must pass a second factor (`mfa.required: 'always'`, or a function). [MFA](./mfa)
- [ ] Recovery codes are on (`mfa.recoveryCodes`), so that a lost device does not lock a user out. [Factors](./mfa#factors)
- [ ] The lifetime of the trusted devices (`mfa.trustedDevices.ttl`) suits the risk of the app. [Trusted devices](./mfa#trusted-devices)

## Passkeys

- [ ] `rpId` and `origins` name your domains only, and `userVerification` stays `'required'`, so that a passkey counts as two factors. [Passkeys](./passkeys)
- [ ] The `passkey.counter_invalid` event raises an alert: a cloned passkey. [Cloned passkeys](./passkeys#cloned-passkeys)

## Social login

- [ ] `linking` stays `'explicit'` unless every provider verifies the addresses it gives. [Linking](./oauth#linking)
- [ ] The tokens of the providers are kept (`storeTokens`) only when the app calls their APIs. [Provider tokens](./oauth#provider-tokens)

## Enterprise SSO

- [ ] `resolveUser` trusts an address only for the domains its connection owns, and rejects the others with `ssoRejected()`. [Resolving the user](./sso#resolving-the-user)
- [ ] The domains that log in with their IdP are enforced (`enforced: true`), so that no password or link bypasses it. [Enforcement](./sso#discovery-and-enforcement)
- [ ] `trustIdpMfa` is on only for IdPs that enforce their MFA. [MFA of the IdP](./sso#mfa-of-the-idp)
- [ ] SAML IdP-initiated logins stay off unless a tenant needs them. [IdP-initiated logins](./sso#idp-initiated-logins)
- [ ] With several instances, the SAML replay store is shared. [Replays](./sso#replays)
- [ ] The certificates of the IdPs are rotated with both in `idpCertificates` during the switch. [Certificate rotation](./sso#certificate-rotation)

## Authorization

- [ ] Every route reading or changing a resource checks that the user may access **this** resource, not only that a user is logged in. [Authorization](./protecting-routes#authentication-is-not-authorization)
- [ ] Response schemas list the returned fields: password hashes and internal fields never reach the client. [Validation](/routing/validation#validating-the-response)
- [ ] The routes of a backoffice require its client and a role (`requireClient()`, `requireRole()`). [Clients](./clients)

## The app

- [ ] `exposeErrors` is disabled in production. [Errors](/routing/errors#details-in-development)
- [ ] Unexpected errors are reported (`onError`), and login failures are logged (`onLoginFailed`). [Login events](./passwords#login-events)
- [ ] Dependencies are kept up to date, and the security advisories of Dotpress are followed: see the [security policy](https://github.com/dotpressjs/dotpress/security/policy).
