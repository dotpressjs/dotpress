import { isGsm7 } from '../encoding.js'
import type { SmsProvider } from '../sms.js'
import {
  checkHttpOptions,
  idOf,
  readJson,
  responseError,
  stringOf,
  withCode,
  type HttpProviderOptions,
} from './http.js'

/** Options of `createBrevoProvider()`. */
export interface BrevoProviderOptions extends HttpProviderOptions {
  /** API key (v3). */
  apiKey: string
  /** Base URL of the API. Defaults to `https://api.brevo.com`. */
  baseUrl?: string | undefined
}

const DEFAULT_BASE_URL = 'https://api.brevo.com'

/**
 * Creates a provider that sends transactional SMS with the API of
 * [Brevo](https://www.brevo.com) (v3), through `fetch`: no dependency. The
 * sender has up to 11 letters and digits, or 15 digits.
 *
 * ```ts
 * const provider = createBrevoProvider({ apiKey: process.env.BREVO_API_KEY! })
 * ```
 */
export const createBrevoProvider = (
  options: BrevoProviderOptions
): SmsProvider => {
  const { values, baseUrl, fetch } = checkHttpOptions(
    'createBrevoProvider()',
    options,
    ['apiKey'],
    DEFAULT_BASE_URL
  )
  const url = `${baseUrl}/v3/transactionalSMS/send`

  return {
    name: 'brevo',
    send: async (message) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'api-key': values.apiKey,
        },
        body: JSON.stringify({
          sender: message.from,
          recipient: message.to.slice(1),
          content: message.text,
          type: 'transactional',
          // Without it, characters outside the GSM alphabet are lost.
          unicodeEnabled: !isGsm7(message.text),
        }),
      })
      const result = await readJson(response)
      if (!response.ok) {
        throw responseError(
          'brevo',
          response,
          withCode(stringOf(result, 'code'), stringOf(result, 'message'))
        )
      }
      return { messageId: idOf(result, 'messageId') }
    },
  }
}
