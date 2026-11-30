---
'@dotpress/auth': minor
---

Magic link and handoff codes:

- `magicLink`: `POST /auth/magic-link` (same answer for every address) and `POST /auth/magic-link/verify`. The link logs in once, verifies the address, and can be bound to the requesting device with PKCE (`codeChallenge`, `codeVerifier`), chosen by the client. With `magicLink.signUp`, unknown addresses get an account when the link is used, unless `signUp.mode` is `'closed'` (`SIGN_UP_DISABLED`). Needs `users.setPasswordHash()`, `tokens.invalidate()`, and the methods of the claim in the other stores the data provider defines.
- A link used on an unverified account claims it: its password, passkeys, linked identities, second factors, recovery codes and trusted devices are removed, its sessions are revoked (reason `account_claimed`), its pending links are invalidated, and the address receives `account_claimed` when something was removed.
- `handoff`: `POST /auth/token` exchanges the one-time codes of `auth.handoff.issue()` for a session, bound to PKCE by default (`handoff.pkce`).
- New route errors `INVALID_CODE_VERIFIER` and `CODE_CHALLENGE_REQUIRED`, event `magic_link.requested`, message and mail template `magic_link`.
- A password change or reset, and a confirmed email change, invalidate the pending magic links and handoff codes of the account.
