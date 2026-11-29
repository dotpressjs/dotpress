---
'@dotpress/auth': minor
---

- `@dotpress/auth/testing`: `createMemoryDataProvider({ users })`, a complete data provider in memory (with `transaction()` and `recordEvent()`), for tests and prototypes.
- `@dotpress/auth/conformance`: `describeDataProvider({ create, reset })`, a Vitest suite asserting the contract of a data provider against the real database (refresh tokens, revocations, transactions). Vitest is an optional peer dependency.
