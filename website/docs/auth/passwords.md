# Passwords and brute force

## Hashing

Passwords are hashed by a **hasher**: bcrypt with a cost of **12** by default, like Rails and Laravel, about 200 ms per login on a recent laptop. Measure it on your servers: the cost slows down an attacker who stole the hashes, and your logins too.

```ts
const passwordHash = await auth.passwords.hash(password) // at sign-up
const valid = await auth.passwords.verify(password, passwordHash)
```

`hashPassword(password, { hasher })` hashes without an auth service, in a script that creates accounts.

Passwords are normalized (Unicode NFC) before hashing: `é` typed as one character or as `e` and an accent gives the same hash. Hashes stored without normalization still verify.

### Hashers

| Hasher | Import | Runtime |
| --- | --- | --- |
| `createBcryptHasher({ rounds })` | `@dotpress/auth` | every runtime |
| `createArgon2idHasher({ memory, iterations, parallelism })` | `@dotpress/auth/argon2` | Node.js 24.7 or later |

argon2id is the first choice of OWASP. `createArgon2idHasher()` uses `crypto.argon2()` of Node.js, with the OWASP parameters by default (19 MiB, 2 iterations, 1 lane), and writes PHC strings (`$argon2id$v=19$m=19456,t=2,p=1$…`) that other implementations read. On older versions, it throws at startup: keep bcrypt.

```ts
import { createArgon2idHasher } from '@dotpress/auth/argon2'

createAuth({
  password: { hasher: createArgon2idHasher() },
})
```

`hashPassword()` of `@dotpress/auth/argon2` hashes with argon2id by default.

A hasher is an object with an `id`, and the `hash()`, `verify()`, `owns(hash)` and `needsRehash(hash)` methods: implement `PasswordHasher` to read another format (scrypt, PBKDF2 of a former system).

### The 72-byte limit of bcrypt

bcrypt reads the first 72 bytes of a password, in UTF-8, and ignores the rest. Rather than truncating silently, the bcrypt hasher throws for longer passwords. Check the length in the schemas of sign-up and password change, so that users get a validation error, or use `auth.passwords.check()` (see below), which reports it:

```ts twoslash
import { isPasswordTooLong } from '@dotpress/auth'
import { z } from 'zod'
// ---cut---
const Password = z
  .string()
  .min(12)
  .refine((password) => !isPasswordTooLong(password), 'Password too long')
```

72 bytes are 72 ASCII characters, fewer with accents or emojis (`é` takes 2 bytes). Logins are not limited: passwords created before the check keep working. argon2id has no such limit.

### Password policy

`auth.passwords.check(password, { email, username })` applies the `password.policy` setting, following the NIST guidelines (SP 800-63B): long passwords rather than complex ones (no forced mix of digits and symbols, no periodic change), any character accepted, spaces included.

```ts
createAuth({
  password: {
    policy: {
      minLength: 12, // default 8, in characters
      maxLength: 128, // default 128
      forbidIdentifier: true, // default: no username or email local part inside
      isCompromised: async (password) => pwned(password), // known leaks
    },
  },
})

const result = await auth.passwords.check(password, { email })
if (!result.valid) return badRequestError('WEAK_PASSWORD', { rule: result.rule })
```

`rule` is `min_length`, `max_length` (also over the 72 bytes of bcrypt), `contains_identifier` or `compromised`; a [password change](./password-reset#change) also answers `same_as_current`. The routes of sign-up, password reset and password change apply the policy themselves, with `400 WEAK_PASSWORD` and `data.rule`. For `isCompromised`, the k-anonymity API of [Have I Been Pwned](https://haveibeenpwned.com/API/v3#PwnedPasswords) only receives the first 5 characters of the SHA-1 of the password.

### Upgrading the hashes

Implement the optional `updatePasswordHash(userId, passwordHash, previousHash)` method of the data provider: at each successful login, a hash of a legacy hasher, or of the active one with other parameters, is replaced by a new one, computed from the password just verified. It is a compare-and-set: store the new hash only while the stored one is still `previousHash`, the hash the login checked, so that a password reset or change made meanwhile is kept (`UPDATE … SET password_hash = $2 WHERE id = $1 AND password_hash = $3`). Without it, `users.setPasswordHash()` upgrades the hash, after the account is read again in the step. An error of the method is logged, and does not fail the login. Each upgrade emits a `password.rehashed` [event](./events).

Raising the bcrypt cost then upgrades the users as they log in. To move from bcrypt to argon2id, keep bcrypt as a legacy hasher: it only verifies.

```ts
createAuth({
  password: {
    hasher: createArgon2idHasher(),
    legacyHashers: [createBcryptHasher()],
  },
})
```

While old hashes remain, their accounts answer in another time than unknown usernames, which can reveal that they exist (see below). Accept it during the migration.

## Account enumeration

A failed login gets the same `401 INVALID_LOGIN` response, in the same time, whether the username is unknown, the account has no password, or the password is wrong: a login runs the same number of hash checks for every user (the Unicode normalization included), and unknown users are checked against a dummy hash of the active hasher, computed at startup. An attacker cannot learn which usernames exist. Two things keep it effective:

- the active hasher must match the hashes in your database (its cost, its parameters);
- `onLoginFailed` must do the same work whatever the `errorType`: do not update the user row only on `invalid_password`.

Apply the same care to your own routes: a sign-up that answers "email already used", or a password reset that answers "unknown email", reveals the accounts. Answer the same way, and send an email instead.

## Brute force protection

Login attempts are limited by default, before the password is checked:

| Counter | Default | Against |
| --- | --- | --- |
| `usernameAndIp` | 5 per minute | brute force from one client, without letting others lock the account |
| `username` | 100 per hour | distributed brute force on one account |
| `ip` | off | one client trying many accounts |

Over a limit, the login answers `429 TOO_MANY_LOGIN_ATTEMPTS` with a `Retry-After` header and `data.retryAfterSeconds`, and `onLoginFailed` gets `errorType: 'too_many_attempts'`. Attempts are counted whether the account exists or not, so a `429` reveals nothing. A successful login clears the `usernameAndIp` counters of the client. Usernames are normalized (letter case, spaces), and the keys of the counters are hashed.

```ts
createAuth({
  rateLimits: {
    store: redisStore, // see below
    login: {
      usernameAndIp: { max: 10, window: '1m' },
      // Several windows: all are checked.
      ip: [
        { max: 20, window: '1m' },
        { max: 500, window: '1d' },
      ],
    },
  },
})
```

A limit counts every attempt by default (`count: 'attempts'`), before checking it: parallel attempts cannot pass it. With `count: 'failures'`, it counts the failed logins only, so that users who log in successfully never consume it; parallel attempts may exceed it by the number in flight. It needs a store with `peek()`.

```ts
createAuth({
  rateLimits: {
    login: { username: { max: 10, window: '15m', count: 'failures' } },
  },
})
```

A counter that crosses its limit emits a `login.locked` [event](./events). A request already refused by one limit adds nothing to the other counters.

:::warning Behind a proxy
The IP address comes from the HTTP server. Behind a load balancer or a reverse proxy, configure the server to trust the proxy headers (Express `trust proxy`, Fastify `trustProxy`, the `getIp` option of the adapter): otherwise every client shares the address of the proxy, and one attacker locks out everyone on a username. The IP limits always count: the requests without client address share one `unknown` counter, and the loopback addresses one counter each. The first request without client address, or from a loopback address, logs a warning, and each `429` of such a request logs an error. See [Client IP address](/routing/http-options#client-ip-address-behind-a-proxy).
:::

### Other routes

The same store counts the other routes, with their own groups. They answer `429 TOO_MANY_REQUESTS` with `Retry-After`.

| Group | Default | Counts |
| --- | --- | --- |
| `signUp.ip`, `signUp.email` | 5 per hour, 3 per hour per address | sign-ups |
| `emailRequests.email`, `emailRequests.ip` | 3 and 10 per hour | the requests that send a link: verification resend, forgotten password, email change, magic link |
| `tokenChecks.ip` | 10 per 15 minutes | the checks of a link or a code: email verification, password reset, email change confirmation, magic link, handoff code, MFA challenge, passkey login |
| `stepUp.user` | 10 failures and 30 attempts per 15 minutes | wrong current passwords and codes: password change, email change, factor confirmation, [step-up](./step-up) |
| `mfa.sendCode` | 5 per 15 minutes per user | codes sent by email or SMS: [MFA](./mfa), step-up, enrollment |
| `mfa.verify` | 10 failures and 30 attempts per 15 minutes per user | second factors: `/auth/mfa/verify`, `/auth/step-up` |
| `mfa.enrollIp`, `mfa.phoneNumber` | 10 per hour per IP address, 3 per hour per number | enrollments of a factor (`POST /auth/mfa/factors`), and every code sent to a phone number: enrollment, login, step-up |
| `passkeys.ip` | 30 per 15 minutes | [passkey](./passkeys) login challenges |
| `oauth.ip`, `oauth.callbackIp` | 30 per 15 minutes | [social login](./oauth) flows started, and callbacks without a valid state, per IP address |
| `sso.ip`, `sso.callbackIp` | 30 per 15 minutes | [SSO](./sso) flows started and discoveries, and callbacks without a valid state, per IP address |

### A shared store

The default store, `createMemoryRateLimitStore()`, keeps the counters in memory: with several instances of the API, each one counts on its own. Use a shared store, which increments a counter atomically. `RateLimitStore` is the contract of `@dotpress/core`, so a store can serve other rate limits of your app too:

```ts
import type { RateLimitStore } from '@dotpress/core'

// Redis (ioredis)
const redisStore: RateLimitStore = {
  async increment(key, windowSeconds) {
    const results = await redis
      .multi()
      .set(key, 0, 'EX', windowSeconds, 'NX') // starts a window
      .incr(key)
      .pttl(key)
      .exec()
    return {
      count: Number(results![1]![1]),
      resetAt: new Date(Date.now() + Number(results![2]![1])),
    }
  },
  reset: async (key) => void (await redis.del(key)),
  // For count: 'failures'
  async peek(key) {
    const [[, count], [, ttl]] = (await redis.multi().get(key).pttl(key).exec())!
    return count === null
      ? undefined
      : { count: Number(count), resetAt: new Date(Date.now() + Number(ttl)) }
  },
}
```

```sql
-- PostgreSQL: rate_limits (key TEXT PRIMARY KEY, count INT, reset_at TIMESTAMPTZ)
INSERT INTO rate_limits (key, count, reset_at) VALUES ($1, 1, now() + make_interval(secs => $2))
ON CONFLICT (key) DO UPDATE SET
  count = CASE WHEN rate_limits.reset_at <= now() THEN 1 ELSE rate_limits.count + 1 END,
  reset_at = CASE WHEN rate_limits.reset_at <= now() THEN EXCLUDED.reset_at ELSE rate_limits.reset_at END
RETURNING count, reset_at;
```

`rateLimits: false` disables the protection, only when the infrastructure (an API gateway, a WAF) already limits `/auth/login`. `createAuth()` refuses it with `oauth` or `sso`, whose store keeps the states already used: turn the limits off one by one instead.

### Custom policies

`beforeLogin` runs after the rate limits and before the password check: return an error to reject the attempt (a blocked address, a CAPTCHA required after some failures…).

```ts
createAuth({
  beforeLogin: async ({ username, ipAddress, clientId, req }) => {
    if (await blockedAddresses.has(ipAddress)) return forbiddenError('LOGIN_BLOCKED')
  },
})
```

## Login events

`onLoginSuccess` and `onLoginFailed` receive each attempt, with the username, the client and the IP address. For an audit log, use the [events](./events): `login.succeeded`, `login.failed` and `login.locked`, recorded in the transaction of the login.
