---
'@dotpress/auth': minor
---

Enterprise single sign-on (OIDC and SAML), multi-tenant:

- `createSso({ connections | findConnection, discover?, resolveUser, baseUrl, trustIdpMfa?, replayStore?, protocols?, fetch? })` of `@dotpress/auth/sso` (optional peer dependency `oauth4webapi`), passed as `createAuth({ sso })`; it needs `secrets` and `redirects`. OIDC connections verify the ID token signature against the JWKS of the issuer.
- `createSamlProtocol()` of `@dotpress/auth/saml` (Node.js only, optional peer dependency `@node-saml/node-saml`) adds SAML connections: AuthnRequest (HTTP-Redirect), Assertion Consumer Service (HTTP-POST), signature with several IdP certificates, audience, recipient, `InResponseTo`, validity with clock skew, single use of the assertions, IdP-initiated responses per connection, service provider metadata.
- Routes `POST /auth/sso/discover`, `GET /auth/sso/:connectionId/start`, `GET /auth/sso/:connectionId/oidc/callback`, `POST /auth/sso/:connectionId/saml/acs`, `GET /auth/sso/:connectionId/saml/metadata`; service `auth.sso`; route toggles `ssoDiscover` and `sso`.
- `resolveUser` maps the IdP account to a user (just-in-time provisioning, memberships); `ssoRejected(reason)` rejects the login with `SSO_REJECTED`. The identity is stored with the provider `sso:<connectionId>`. Sessions get `method: 'sso'` and `amr: ['fed']`, plus `mfa` with `trustIdpMfa` when the IdP reports it.
- `discover` returning `enforced: true` blocks the other logins, the password reset, the magic links and the sign-up of the address with `SSO_REQUIRED` (`data.connectionId`).
- Route errors `SSO_NOT_CONFIGURED`, `SSO_ASSERTION_INVALID`, `SSO_REJECTED`, `SSO_REQUIRED`; events `sso.login_succeeded`, `sso.login_failed`; login failure reason `sso_required`; rate limit `rateLimits.sso.ip`.
