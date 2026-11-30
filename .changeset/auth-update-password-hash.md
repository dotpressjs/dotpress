---
'@dotpress/auth': minor
---

`DataProvider.updatePasswordHash(userId, passwordHash, previousHash)` receives the hash the login checked: store the new hash only while the stored one is still `previousHash` (compare-and-set), so that a password reset or change made during the login is kept. An implementation that ignores the third argument keeps working. Without `updatePasswordHash()`, the login upgrades the hash with `users.setPasswordHash()` after reading the account again. `describeDataProvider()` tests it with the `updatePasswordHash` feature.
