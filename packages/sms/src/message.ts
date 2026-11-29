import { SmsMessageError } from './errors.js'

/** Message given to providers. */
export interface SmsMessage {
  /** Phone number of the recipient, in E.164 format: `+33612345678`. */
  readonly to: string
  /**
   * Sender: a phone number in E.164 format, a short code or an
   * alphanumeric sender ID (`Acme`).
   */
  readonly from: string
  readonly text: string
}

/**
 * Checks that `options` is an object without unknown keys. Throws a
 * `TypeError` prefixed with `label`, like `createSms()`.
 */
export const checkKeys = (
  label: string,
  options: unknown,
  allowed: ReadonlySet<string>
): Record<string, unknown> => {
  if (
    typeof options !== 'object' ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new TypeError(`${label}: expected an object of options.`)
  }
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label}: unknown option "${key}".`)
    }
  }
  return options as Record<string, unknown>
}

/** E.164: `+`, then up to 15 digits, the first one not 0. */
const E164 = /^\+[1-9]\d{1,14}$/

/** Whether a string is a phone number in E.164 format. */
export const isE164 = (value: string) => E164.test(value)

/** Fails unless `to` is a phone number in E.164 format. */
export const checkRecipient = (label: string, to: unknown) => {
  if (typeof to !== 'string') {
    throw new TypeError(`${label}: to must be a string.`)
  }
  // The number is left out of the message: errors end up in logs.
  if (!isE164(to)) {
    throw new SmsMessageError(
      'to must be a phone number in E.164 format, like +33612345678.'
    )
  }
  return to
}

/** Fails unless `from` is a non-empty single line. */
export const checkSender = (label: string, from: unknown) => {
  if (typeof from !== 'string' || from.trim() === '') {
    throw new TypeError(`${label}: from must be a non-empty string.`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(from)) {
    throw new SmsMessageError(
      `from must be a single line without control characters: "${from}".`
    )
  }
  return from
}

/** Fails unless `text` is a non-empty string. */
export const checkText = (label: string, text: unknown) => {
  if (typeof text !== 'string') {
    throw new TypeError(`${label}: text must be a string.`)
  }
  if (text.trim() === '') throw new SmsMessageError('text is empty.')
  return text
}
