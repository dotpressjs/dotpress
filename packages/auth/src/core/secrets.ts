export const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Hexadecimal SHA-256 hash of a string. */
export const sha256 = async (value: string) =>
  toHex(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
    )
  )

export const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

export const fromBase64Url = (value: string) =>
  Uint8Array.from(
    atob(value.replaceAll('-', '+').replaceAll('_', '/')),
    (char) => char.charCodeAt(0)
  )

/** A token of 32 random bytes (256 bits), base64url: links, handoff codes. */
export const randomToken = () =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(32)))

/**
 * A random number below `bound`, without modulo bias: values of the last,
 * incomplete range are drawn again (rejection sampling).
 */
const randomBelow = (bound: number) => {
  const limit = Math.floor(0x1_0000_0000 / bound) * bound
  const buffer = new Uint32Array(1)
  for (;;) {
    const [value] = crypto.getRandomValues(buffer)
    if (value! < limit) return value! % bound
  }
}

/** A code of random digits (6 by default), sent by email or SMS. */
export const randomCode = (digits = 6) =>
  Array.from({ length: digits }, () => randomBelow(10)).join('')

/** Crockford base32: no I, L, O, U, read without ambiguity. */
const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz'

/** A recovery code, `xxxxx-xxxxx` in Crockford base32 (50 bits). */
export const randomRecoveryCode = () => {
  const chars = Array.from({ length: 10 }, () => CROCKFORD[randomBelow(32)])
  return `${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`
}

/** A key of the `secrets` setting, decoded. */
export interface SecretKeyMaterial {
  id: string
  bytes: Uint8Array<ArrayBuffer>
}

/**
 * Encryption and keyed hashing with the keys of the `secrets` setting: the
 * first key encrypts, every key decrypts (rotation).
 */
export interface SecretBox {
  /**
   * Encrypts a value (AES-256-GCM): `v2.<keyId>.<iv>.<ciphertext>`,
   * base64url. `context` is authenticated with it (what the value is, and
   * the row it belongs to): `open()` needs the same context, so that a
   * sealed value moved to another row or read as another kind of value
   * does not open. `v2` is the format with the context: values of another
   * format do not open.
   */
  seal(plaintext: string, context: string): Promise<string>
  /**
   * Decrypts a value sealed with `context`; `undefined` when it is
   * invalid, sealed with another context, or its key is gone.
   */
  open(sealed: string, context: string): Promise<string | undefined>
  /**
   * Keyed hashes of a low-entropy secret that must be looked up (recovery
   * codes): `<keyId>.<hmac hex>`, one per key, the active key first. A
   * leaked table cannot be brute-forced offline without the keys.
   */
  lookupHashes(value: string): Promise<string[]>
}

const additionalDataOf = (context: string) =>
  new TextEncoder().encode(`dotpress-auth/${context}`)

const HKDF_INFO = new TextEncoder().encode('dotpress-auth:lookup')

export const createSecretBox = (
  keys: readonly SecretKeyMaterial[]
): SecretBox => {
  interface ImportedKey {
    id: string
    aes: CryptoKey
    hmac: CryptoKey
  }
  let imported: Promise<ImportedKey[]> | undefined

  const importKey = async ({ id, bytes }: SecretKeyMaterial) => {
    const aes = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ])
    // A separate key for the lookups: never the encryption key itself.
    const base = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, [
      'deriveKey',
    ])
    const hmac = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(),
        info: HKDF_INFO,
      },
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign']
    )
    return { id, aes, hmac }
  }

  const getKeys = () => {
    imported ??= Promise.all(keys.map(importKey))
    return imported
  }

  return {
    async seal(plaintext, context) {
      const [active] = await getKeys()
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: additionalDataOf(context) },
        active!.aes,
        new TextEncoder().encode(plaintext)
      )
      return `v2.${active!.id}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`
    },

    async open(sealed, context) {
      const [version, keyId, iv, ciphertext] = sealed.split('.')
      if (version !== 'v2' || !iv || !ciphertext) return undefined
      const key = (await getKeys()).find((item) => item.id === keyId)
      if (!key) return undefined
      try {
        const plaintext = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: fromBase64Url(iv),
            additionalData: additionalDataOf(context),
          },
          key.aes,
          fromBase64Url(ciphertext)
        )
        return new TextDecoder().decode(plaintext)
      } catch {
        // Tampered, or sealed with another key of the same id.
        return undefined
      }
    },

    async lookupHashes(value) {
      const data = new TextEncoder().encode(value)
      return Promise.all(
        (await getKeys()).map(
          async ({ id, hmac }) =>
            `${id}.${toHex(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, data)))}`
        )
      )
    },
  }
}
