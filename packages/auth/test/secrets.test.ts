import { describe, expect, it } from 'vitest'
import {
  createSecretBox,
  randomCode,
  randomRecoveryCode,
  randomToken,
} from '../src/core/secrets.js'
import { resolveSecrets } from '../src/options/secrets.js'

const key = (byte: number) =>
  btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)))

const boxOf = (...keys: { id: string; key: string }[]) =>
  createSecretBox(resolveSecrets({ keys: keys as never })!)

describe('secret box', () => {
  it('seals with the first key and opens with every key', async () => {
    const old = boxOf({ id: 'k1', key: key(1) })
    const sealed = await old.seal('seed', 'test')
    expect(sealed).toMatch(/^v2\.k1\.[\w-]+\.[\w-]+$/)
    expect(await old.seal('seed', 'test')).not.toBe(sealed)

    const rotated = boxOf({ id: 'k2', key: key(2) }, { id: 'k1', key: key(1) })
    expect(await rotated.open(sealed, 'test')).toBe('seed')
    expect(await rotated.seal('seed', 'test')).toMatch(/^v2\.k2\./)
    // Unknown key, tampered value, wrong format.
    expect(
      await boxOf({ id: 'k2', key: key(2) }).open(sealed, 'test')
    ).toBeUndefined()
    const [, , iv, data] = sealed.split('.')
    const flipped = `${data!.at(0) === 'A' ? 'B' : 'A'}${data!.slice(1)}`
    expect(await old.open(`v2.k1.${iv}.${flipped}`, 'test')).toBeUndefined()
    expect(await old.open('nope', 'test')).toBeUndefined()
    // The format before the context: another tag, never opened.
    expect(await old.open(`v1.k1.${iv}.${data}`, 'test')).toBeUndefined()
  })

  it('opens a value only with the context it was sealed with', async () => {
    const box = boxOf({ id: 'k1', key: key(1) })
    const sealed = await box.seal('JBSWY3DPEHPK3PXP', 'mfa.totp:u1')
    expect(await box.open(sealed, 'mfa.totp:u1')).toBe('JBSWY3DPEHPK3PXP')
    // Moved to another user's row, or read as another kind of value.
    expect(await box.open(sealed, 'mfa.totp:u2')).toBeUndefined()
    expect(await box.open(sealed, 'oauth.state')).toBeUndefined()
  })

  it('hashes lookups with a key derived per key, one per key', async () => {
    const box = boxOf({ id: 'k2', key: key(2) }, { id: 'k1', key: key(1) })
    const [current, previous] = await box.lookupHashes('abcde-fghjk')
    expect(current).toMatch(/^k2\.[0-9a-f]{64}$/)
    expect(previous).toMatch(/^k1\.[0-9a-f]{64}$/)
    expect(
      await boxOf({ id: 'k1', key: key(1) }).lookupHashes('abcde-fghjk')
    ).toEqual([previous])
  })

  it.each([
    [{ keys: [] }, 'secrets.keys must be a non-empty list'],
    [{ keys: [{ id: 'a.b', key: key(1) }] }, 'secrets.keys[0].id must be'],
    [
      { keys: [{ id: 'a', key: btoa('short') }] },
      'secrets.keys[0].key must be 32 random bytes',
    ],
    [
      { keys: [{ id: 'a', key: '%%' }] },
      'secrets.keys[0].key must be 32 random bytes',
    ],
    [
      {
        keys: [
          { id: 'a', key: key(1) },
          { id: 'a', key: key(2) },
        ],
      },
      'id "a" is used by several keys',
    ],
  ])('rejects invalid keys (%o)', (input, message) => {
    expect(() => resolveSecrets(input as never)).toThrow(message)
  })
})

describe('random values', () => {
  it('generates tokens and codes of the expected shape', () => {
    expect(randomToken()).toMatch(/^[\w-]{43}$/)
    expect(randomToken()).not.toBe(randomToken())
    expect(randomCode()).toMatch(/^\d{6}$/)
    expect(randomCode(8)).toMatch(/^\d{8}$/)
    expect(randomRecoveryCode()).toMatch(
      /^[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/
    )
  })

  it('draws every digit', () => {
    const digits = new Set(Array.from({ length: 200 }, () => randomCode(1)))
    expect(digits.size).toBe(10)
  })
})
