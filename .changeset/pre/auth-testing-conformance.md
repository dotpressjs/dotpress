---
'@dotpress/auth': minor
---

- `@dotpress/auth/testing`: `createMemoryDataProvider({ users })`, a complete data provider in memory (with `transaction()` and `recordEvent()`), for tests and prototypes. Its transactions run one at a time, a failed one undoes only its own writes, and `updatePasswordHash()` is a compare-and-set.
- `@dotpress/auth/conformance`: `describeDataProvider({ create, reset })`, a Vitest suite asserting the contract of a data provider against the real database (refresh tokens, revocations, transactions). Vitest is an optional peer dependency.
