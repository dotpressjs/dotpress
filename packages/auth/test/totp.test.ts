import { describe, expect, it } from 'vitest'
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  totpAt,
  totpUri,
  verifyTotp,
} from '../src/mfa/totp.js'
import { generateTotp } from '../src/testing/index.js'

const RFC_SECRET = base32Encode(
  new TextEncoder().encode('12345678901234567890')
)

describe('totp', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ])('matches RFC 6238 vector at %i', async (time, expected) => {
    expect(await totpAt(RFC_SECRET, Math.floor(time / 30), { digits: 8 })).toBe(
      expected
    )
    expect(
      await verifyTotp(RFC_SECRET, expected, {
        digits: 8,
        period: 30,
        window: 0,
        at: time * 1000,
      })
    ).toBe(Math.floor(time / 30))
  })

  it('applies the window', async () => {
    const secret = generateTotpSecret()
    const at = 1_700_000_000_000
    const step = Math.floor(at / 30000)
    const prev = await totpAt(secret, step - 1, { digits: 6 })
    const next = await totpAt(secret, step + 1, { digits: 6 })
    const far = await totpAt(secret, step + 2, { digits: 6 })
    const opts = { digits: 6 as const, period: 30, at }
    expect(await verifyTotp(secret, prev, { ...opts, window: 1 })).toBe(
      step - 1
    )
    expect(await verifyTotp(secret, next, { ...opts, window: 1 })).toBe(
      step + 1
    )
    expect(
      await verifyTotp(secret, prev, { ...opts, window: 0 })
    ).toBeUndefined()
    expect(
      await verifyTotp(secret, next, { ...opts, window: 0 })
    ).toBeUndefined()
    expect(
      await verifyTotp(secret, far, { ...opts, window: 1 })
    ).toBeUndefined()
  })

  it('rejects codes of the wrong length', async () => {
    const at = 59_000
    const opts = { digits: 8 as const, period: 30, window: 1, at }
    expect(await verifyTotp(RFC_SECRET, '9428708', opts)).toBeUndefined()
    expect(await verifyTotp(RFC_SECRET, '942870820', opts)).toBeUndefined()
    expect(await verifyTotp(RFC_SECRET, '9428708a', opts)).toBeUndefined()
  })

  it('round-trips base32', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(23))
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes)
    const secret = generateTotpSecret()
    expect(secret).toMatch(/^[A-Z2-7]{32}$/)
    const spaced = `${secret.toLowerCase().replace(/(.{4})/g, '$1 ')}====`
    expect(base32Decode(spaced)).toEqual(base32Decode(secret))
  })

  it('builds an otpauth URI', () => {
    expect(
      totpUri({
        issuer: 'My App',
        accountName: 'a@b.c',
        secret: 'ABC',
        digits: 6,
        period: 30,
      })
    ).toBe(
      'otpauth://totp/My%20App:a%40b.c?secret=ABC&issuer=My%20App&algorithm=SHA1&digits=6&period=30'
    )
  })

  it('generateTotp agrees with verifyTotp', async () => {
    const secret = generateTotpSecret()
    const at = new Date(1_700_000_000_000)
    const code = await generateTotp(secret, at)
    expect(code).toMatch(/^\d{6}$/)
    expect(
      await verifyTotp(secret, code, {
        digits: 6,
        period: 30,
        window: 0,
        at: at.getTime(),
      })
    ).toBe(Math.floor(at.getTime() / 30000))
  })
})
