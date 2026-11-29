---
'@dotpress/auth': minor
---

Magic link and handoff codes:

- `magicLink`: `POST /auth/magic-link` (same answer for every address) and `POST /auth/magic-link/verify`. The link logs in once, verifies the address, and can be bound to the requesting device with PKCE (`codeChallenge`, `codeVerifier`). With `magicLink.signUp`, unknown addresses get an account when the link is used.
- `handoff`: `POST /auth/token` exchanges the one-time codes of `auth.handoff.issue()` for a session, bound to PKCE by default (`handoff.pkce`).
- New route errors `INVALID_CODE_VERIFIER` and `CODE_CHALLENGE_REQUIRED`, event `magic_link.requested`, message and mail template `magic_link`.
- A password reset invalidates the pending magic links of the account.
