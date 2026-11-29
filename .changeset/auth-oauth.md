---
'@dotpress/auth': minor
---

OAuth social login and linked identities:

- `createOAuth({ providers, redirectBaseUrl, signUp?, linking?, storeTokens? })` of `@dotpress/auth/oauth` (optional peer dependency `oauth4webapi`), passed as `createAuth({ oauth })`; it needs `secrets` and `redirects`. Providers: `createGoogleProvider`, `createGitHubProvider`, `createMicrosoftProvider`, `createAppleProvider`, `createOidcProvider`, and `createOAuth2Provider` with a profile mapper.
- Routes `GET /auth/oauth/:provider/start`, `GET` (and `POST` for form_post providers) `/auth/oauth/:provider/callback`, `POST /auth/oauth/:provider/link`, `GET /auth/identities`, `DELETE /auth/identities/:id`; service `auth.oauth`; route toggles `oauth` and `identities`. The callback ends on `redirectTo` with the auth cookies, a handoff `code`, a second factor `challenge`, or an `error` code.
- Logins find the linked identity, link the account of a verified address (`linking: 'verified_email'`) or answer `ACCOUNT_LINK_REQUIRED`, and sign up new users (`signUp`). Sessions get `method: 'oauth'` and `amr: ['fed']`.
- Optional store `identities`, covered by the memory data provider and the conformance suite; rate limit `rateLimits.oauth.ip`.
- Route errors `OAUTH_STATE_INVALID`, `OAUTH_FAILED`, `OAUTH_EMAIL_NOT_VERIFIED`, `ACCOUNT_LINK_REQUIRED`, `IDENTITY_ALREADY_LINKED`, `IDENTITY_NOT_FOUND`; events `identity.linked`, `identity.unlinked`, and `provider` on `user.signed_up`. `LAST_LOGIN_METHOD` counts the identities.
- `@dotpress/auth/testing` exports `createFakeOidcProvider()`.
