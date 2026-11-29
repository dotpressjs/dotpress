import { basicAuth } from '../encoding.js'
import type { SmsProvider } from '../sms.js'
import {
  checkHttpOptions,
  readJson,
  responseError,
  stringOf,
  withCode,
  type HttpProviderOptions,
} from './http.js'

/** Options of `createVonageProvider()`. */
export interface VonageProviderOptions extends HttpProviderOptions {
  /** API key of the account. */
  apiKey: string
  /** API secret of the account. */
  apiSecret: string
  /**
   * Base URL of the API. Defaults to `https://api.nexmo.com`; regional
   * endpoints: `https://api-eu.vonage.com`, `https://api-us.vonage.com`.
   */
  baseUrl?: string | undefined
}

const DEFAULT_BASE_URL = 'https://api.nexmo.com'

/**
 * Creates a provider that sends messages with the Messages API of
 * [Vonage](https://www.vonage.com) (SMS channel), through `fetch`: no
 * dependency.
 *
 * ```ts
 * const provider = createVonageProvider({
 *   apiKey: process.env.VONAGE_API_KEY!,
 *   apiSecret: process.env.VONAGE_API_SECRET!,
 * })
 * ```
 */
export const createVonageProvider = (
  options: VonageProviderOptions
): SmsProvider => {
  const { values, baseUrl, fetch } = checkHttpOptions(
    'createVonageProvider()',
    options,
    ['apiKey', 'apiSecret'],
    DEFAULT_BASE_URL
  )
  const authorization = basicAuth(values.apiKey, values.apiSecret)
  const url = `${baseUrl}/v1/messages`

  return {
    name: 'vonage',
    send: async (message) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization,
        },
        // Numbers without the leading +, as the API expects.
        body: JSON.stringify({
          message_type: 'text',
          channel: 'sms',
          to: message.to.slice(1),
          from: message.from.replace(/^\+(?=\d+$)/, ''),
          text: message.text,
        }),
      })
      const result = await readJson(response)
      if (!response.ok) {
        // Problem details (RFC 7807): `{ type, title, detail }`.
        throw responseError(
          'vonage',
          response,
          withCode(stringOf(result, 'title'), stringOf(result, 'detail')) ??
            stringOf(result, 'title')
        )
      }
      return { messageId: stringOf(result, 'message_uuid') }
    },
  }
}
