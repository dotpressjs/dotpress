---
'@dotpress/auth': major
---

Password hashers and policy. Breaking changes:

- `passwordHashRounds` is replaced by `password.hasher`: `createAuth({ password: { hasher: createBcryptHasher({ rounds: 10 }) } })`. The old option throws with the new name. bcrypt with a cost of 12 stays the default.
- The password methods of the service move to `auth.passwords`: `auth.passwords.hash()` replaces `auth.hashPassword()`, `auth.passwords.verify()` replaces `auth.verifyPassword()`, `auth.passwords.needsRehash()` replaces `auth.passwordNeedsRehash()`. `auth.rehashPassword()` is removed: the login route upgrades the hashes itself.
- `generatePasswordHash(password, { rounds })` is replaced by `hashPassword(password, { hasher })`, and `PasswordHashOptions` by `HashPasswordOptions`.

Additions:

- `@dotpress/auth/argon2` (Node.js 24.7 or later): `createArgon2idHasher()`, argon2id of `node:crypto` with the OWASP parameters, PHC strings compatible with the other implementations, and `hashPassword()` with argon2id by default.
- `password.legacyHashers`: hashers accepted to verify existing hashes only. A successful login hashes the password again with the active hasher when `updatePasswordHash()` is defined, for example to move from bcrypt to argon2id.
- `password.policy` and `auth.passwords.check(password, { email, username })`: length in characters (8 to 128 by default), no username or email local part, and an optional `isCompromised()` check. `PasswordHasher`, `PasswordCheck` and `PasswordRule` are exported.
- Passwords are normalized (Unicode NFC) before hashing; hashes of passwords stored without normalization still verify.
