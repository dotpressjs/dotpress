import type { SecretKeyMaterial } from '../core/secrets.js'
import type { SecretsOptions } from '../types.js'
import { assertKnown } from './assert.js'

const decodeBase64 = (value: string) => {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

/** The keys of the `secrets` setting, checked and decoded. */
export const resolveSecrets = (
  input: SecretsOptions | undefined
): readonly SecretKeyMaterial[] | undefined => {
  if (input === undefined) return undefined
  assertKnown(input, ['keys'], 'secrets.')
  if (!Array.isArray(input.keys) || input.keys.length === 0) {
    throw new TypeError(
      'createAuth(): secrets.keys must be a non-empty list of { id, key }.'
    )
  }

  const ids = new Set<string>()
  return input.keys.map((entry, index) => {
    const label = `secrets.keys[${index}]`
    assertKnown(entry, ['id', 'key'], `${label}.`)
    if (typeof entry.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.id)) {
      throw new TypeError(
        `createAuth(): ${label}.id must be a non-empty string of letters, digits, "-" and "_".`
      )
    }
    if (ids.has(entry.id)) {
      throw new TypeError(
        `createAuth(): secrets.keys: id "${entry.id}" is used by several keys.`
      )
    }
    ids.add(entry.id)
    const bytes =
      typeof entry.key === 'string' ? decodeBase64(entry.key) : undefined
    if (bytes?.length !== 32) {
      throw new TypeError(
        `createAuth(): ${label}.key must be 32 random bytes, base64 encoded (openssl rand -base64 32).`
      )
    }
    return { id: entry.id, bytes }
  })
}
