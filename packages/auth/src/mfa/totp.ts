const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export const base32Encode = (bytes: Uint8Array): string => {
  let output = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
    buffer &= (1 << bits) - 1
  }
  if (bits > 0) output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31]
  return output
}

export const base32Decode = (input: string): Uint8Array<ArrayBuffer> => {
  const clean = input.replace(/[\s=]/g, '').toUpperCase()
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of clean) {
    const value = BASE32_ALPHABET.indexOf(char)
    if (value === -1)
      throw new Error('base32Decode(): input must be a base32 string')
    buffer = (buffer << 5) | value
    bits += 5
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 255)
      bits -= 8
    }
    buffer &= (1 << bits) - 1
  }
  return new Uint8Array(out)
}

export const generateTotpSecret = (): string =>
  base32Encode(crypto.getRandomValues(new Uint8Array(20)))

export const totpAt = async (
  secret: string,
  step: number,
  { digits }: { digits: 6 | 8 }
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    base32Decode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  )
  const counter = new Uint8Array(8)
  let value = step
  for (let i = 7; i >= 0; i--) {
    counter[i] = value % 256
    value = Math.floor(value / 256)
  }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter))
  const offset = mac[19]! & 0x0f
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!
  return String(binary % 10 ** digits).padStart(digits, '0')
}

const constantTimeEqual = (a: string, b: string): boolean => {
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++)
    diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) | 0)
  return diff === 0
}

export interface VerifyTotpOptions {
  digits: 6 | 8
  period: number
  window: number
  at?: number
}

export const verifyTotp = async (
  secret: string,
  code: string,
  { digits, period, window, at = Date.now() }: VerifyTotpOptions
): Promise<number | undefined> => {
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) return undefined
  const current = Math.floor(at / 1000 / period)
  let match: number | undefined
  for (let step = current - window; step <= current + window; step++) {
    if (step < 0) continue
    const candidate = await totpAt(secret, step, { digits })
    if (constantTimeEqual(candidate, code) && match === undefined) match = step
  }
  return match
}

export interface TotpUriOptions {
  issuer: string
  accountName: string
  secret: string
  digits: 6 | 8
  period: number
}

export const totpUri = ({
  issuer,
  accountName,
  secret,
  digits,
  period,
}: TotpUriOptions): string => {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`
  const query = [
    `secret=${encodeURIComponent(secret)}`,
    `issuer=${encodeURIComponent(issuer)}`,
    'algorithm=SHA1',
    `digits=${digits}`,
    `period=${period}`,
  ].join('&')
  return `otpauth://totp/${label}?${query}`
}
