const encoder = new TextEncoder()

/** UTF-8 bytes of a string. */
export const utf8 = (text: string) => encoder.encode(text)

/** Characters of the GSM 03.38 alphabet: basic set and extension table. */
const GSM_7 = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà' +
    '\f^{}\\[~]|€'
)

/**
 * Whether a text fits the GSM 03.38 alphabet (7-bit encoding, 160
 * characters per SMS). Other texts need the UCS-2 encoding (70 characters
 * per SMS).
 */
export const isGsm7 = (text: string) => {
  for (const character of text) {
    if (!GSM_7.has(character)) return false
  }
  return true
}

/** `Authorization` header of HTTP Basic authentication (UTF-8 credentials). */
export const basicAuth = (username: string, password: string) =>
  `Basic ${btoa(String.fromCharCode(...utf8(`${username}:${password}`)))}`

/** Lowercase hexadecimal of bytes. */
export const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')

/** SHA-1 of a string, in hexadecimal (Web Crypto). */
export const sha1Hex = async (text: string) =>
  hex(await crypto.subtle.digest('SHA-1', utf8(text)))

/** SHA-256 of a string, in hexadecimal (Web Crypto). */
export const sha256Hex = async (text: string) =>
  hex(await crypto.subtle.digest('SHA-256', utf8(text)))

/** HMAC-SHA256 of a string with a key (Web Crypto). */
export const hmacSha256 = async (key: ArrayBuffer | Uint8Array, text: string) =>
  crypto.subtle.sign(
    'HMAC',
    await crypto.subtle.importKey(
      'raw',
      key as BufferSource,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    ),
    utf8(text)
  )
