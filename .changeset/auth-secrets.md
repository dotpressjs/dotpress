---
'@dotpress/auth': minor
---

`secrets` setting: `secrets: { keys: [{ id, key }] }`, 32-byte keys in base64 with rotation (the first key encrypts, every key decrypts). It protects the secrets that the features store (TOTP secrets, recovery codes, provider tokens, state cookies). Each sealed value is bound to its context (AES-GCM additional data): copied to another row or purpose, it does not decrypt. `RequestMeta` type, the request of an event.
