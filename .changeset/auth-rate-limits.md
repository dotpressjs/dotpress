---
'@dotpress/auth': major
---

`loginThrottle` is replaced by `rateLimits`: `rateLimits: { store, login: { usernameAndIp, username, ip } }`, and `LoginThrottleOptions` by `RateLimitsOptions`. The old option throws with the new name. The defaults do not change: 5 attempts per minute per username and IP address, 100 per hour per username.

- A key takes several windows (`[{ max: 10, window: '1m' }, { max: 100, window: '1d' }]`), all checked.
- `count: 'failures'` counts the failed logins only, so that successful users never consume the limit; it needs a store with `peek()`.
- `login.ip` limits one client trying many accounts (off by default).
- The IP limits always count: requests without client address share the `unknown` counter, and the first one, or the first from a loopback address, logs a warning (behind a proxy, give the adapter a `getIp`). A request refused by one limit adds nothing to the other counters.
- The counter keys include the window: `dotpress:login:username-ip:60:<hash>`.
