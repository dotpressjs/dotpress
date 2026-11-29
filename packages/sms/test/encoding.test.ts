import { describe, expect, it } from 'vitest'
import { basicAuth, isGsm7 } from '../src/encoding.js'

describe('isGsm7()', () => {
  it.each([
    'Votre code : 123456. Ne le partagez pas.',
    'Hola ¿Ñandù? Ünd €5 [x] {y} ~ | ^ \\',
    'Line 1\nLine 2\r',
  ])('accepts the GSM alphabet: %s', (text) => {
    expect(isGsm7(text)).toBe(true)
  })

  it.each(['Hôtel', 'Ваш код', '验证码', 'Code 🔐', 'ç'])(
    'rejects other characters: %s',
    (text) => {
      expect(isGsm7(text)).toBe(false)
    }
  )
})

describe('basicAuth()', () => {
  it('encodes UTF-8 credentials', () => {
    expect(basicAuth('Aladdin', 'open sesame')).toBe(
      'Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ=='
    )
    expect(basicAuth('é', 'ü')).toBe(
      `Basic ${Buffer.from('é:ü').toString('base64')}`
    )
  })
})
