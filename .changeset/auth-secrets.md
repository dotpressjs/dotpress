---
'@dotpress/auth': minor
---

`secrets` setting: `secrets: { keys: [{ id, key }] }`, 32-byte keys in base64 with rotation (the first key encrypts, every key decrypts). It protects the secrets that the coming features store (TOTP seeds, recovery codes). `RequestMeta` type, the request of an event.
