import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto'
import type { SecretKey } from '@dotpress/auth'

/** Encrypts the secrets the app stores, bound to their record. */
export interface SecretCipher {
  /** `v1.<keyId>.<iv>.<ciphertext>.<tag>`, base64url. */
  seal(plaintext: string, context: string): string
  /** The plaintext; throws for a value sealed with another context or a removed key. */
  open(sealed: string, context: string): string
}

const INFO = 'saas-auth:stored-secrets'

/**
 * AES-256-GCM with the `secrets` keys of the auth (`AUTH_SECRET_KEY`),
 * through a key derived for this use only (HKDF): the first key seals,
 * every key opens, for a rotation. The context (the id of the record) is
 * authenticated: a value copied to another record does not open.
 */
export const createSecretCipher = (
  keys: readonly SecretKey[]
): SecretCipher => {
  const derived = new Map(
    keys.map(({ id, key }) => [
      id,
      Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64'), '', INFO, 32)),
    ])
  )
  const [active] = keys
  if (!active) throw new TypeError('createSecretCipher(): a key is required.')

  return {
    seal: (plaintext, context) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', derived.get(active.id)!, iv)
      cipher.setAAD(Buffer.from(context))
      const ciphertext = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final(),
      ])
      return [
        'v1',
        active.id,
        iv.toString('base64url'),
        ciphertext.toString('base64url'),
        cipher.getAuthTag().toString('base64url'),
      ].join('.')
    },

    open: (sealed, context) => {
      const [version, keyId = '', iv, ciphertext, tag] = sealed.split('.')
      const key = derived.get(keyId)
      if (version !== 'v1' || !key || !iv || !ciphertext || !tag) {
        throw new Error('A stored secret is invalid, or its key is gone.')
      }
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(iv, 'base64url')
      )
      decipher.setAAD(Buffer.from(context))
      decipher.setAuthTag(Buffer.from(tag, 'base64url'))
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64url')),
        decipher.final(),
      ]).toString('utf8')
    },
  }
}
