---
'@dotpress/auth': major
---

`loginThrottle` is replaced by `rateLimits`: `rateLimits: { store, login: { usernameAndIp, username, ip } }`, and `LoginThrottleOptions` by `RateLimitsOptions`. The old option throws with the new name. The defaults do not change: 5 attempts per minute per username and IP address, 100 per hour per username.

- A key takes several windows (`[{ max: 10, window: '1m' }, { max: 100, window: '1d' }]`), all checked.
- `count: 'failures'` counts the failed logins only, so that successful users never consume the limit; it needs a store with `peek()`.
- The defaults of `stepUp.user` and `mfa.verify` pair a `failures` limit with an atomic ceiling of attempts: 10 failures and 30 attempts per 15 minutes per user. A `failures` counter is read before the check and written after it, so parallel guesses of a TOTP or recovery code (no challenge of their own) could pass it; the attempts counter caps them.
- `login.ip` limits one client trying many accounts (off by default).
- The IP limits always count: requests without client address share the `unknown` counter, and the first one, or the first from a loopback address, logs a warning, and each `429` of such a request logs an error (behind a proxy, give the adapter a `getIp`). A request refused by one limit adds nothing to the other counters.
- The counter keys include the window: `dotpress:login:username-ip:60:<hash>`.
