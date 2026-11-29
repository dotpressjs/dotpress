---
'@dotpress/auth': minor
---

`describeDataProvider()` of `@dotpress/auth/conformance` takes `features`, the stores and methods the data provider implements (`true`: required and tested, `false`: skipped), and `seedUser`, which creates the users the tables with foreign keys need. Stores left out of `features` are tested when defined, and their tests show as skipped otherwise. The suite checks more parallel calls: session revocation, address changes, primary factors, passkey credential IDs and identities.
