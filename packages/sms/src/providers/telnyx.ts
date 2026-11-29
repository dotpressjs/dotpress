import type { SmsProvider } from '../sms.js'
import {
  checkHttpOptions,
  readJson,
  responseError,
  stringOf,
  withCode,
  type HttpProviderOptions,
} from './http.js'

/** Options of `createTelnyxProvider()`. */
export interface TelnyxProviderOptions extends HttpProviderOptions {
  /** API key (v2). */
  apiKey: string
  /** Base URL of the API. Defaults to `https://api.telnyx.com`. */
  baseUrl?: string | undefined
}

const DEFAULT_BASE_URL = 'https://api.telnyx.com'

/** First error of the API: `{ errors: [{ code, title, detail }] }`. */
const errorOf = (result: unknown) => {
  const errors = (result as { errors?: unknown } | undefined)?.errors
  const error: unknown = Array.isArray(errors) ? errors[0] : undefined
  return withCode(
    stringOf(error, 'code'),
    stringOf(error, 'detail') ?? stringOf(error, 'title')
  )
}

/**
 * Creates a provider that sends messages with the
 * [Telnyx](https://telnyx.com) Messaging API (v2), through `fetch`: no
 * dependency.
 *
 * ```ts
 * const provider = createTelnyxProvider({ apiKey: process.env.TELNYX_API_KEY! })
 * ```
 */
export const createTelnyxProvider = (
  options: TelnyxProviderOptions
): SmsProvider => {
  const { values, baseUrl, fetch } = checkHttpOptions(
    'createTelnyxProvider()',
    options,
    ['apiKey'],
    DEFAULT_BASE_URL
  )
  const { apiKey } = values
  const url = `${baseUrl}/v2/messages`

  return {
    name: 'telnyx',
    send: async (message) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from: message.from,
          to: message.to,
          text: message.text,
          type: 'SMS',
        }),
      })
      const result = await readJson(response)
      if (!response.ok) {
        throw responseError('telnyx', response, errorOf(result))
      }
      return {
        messageId: stringOf(
          (result as { data?: unknown } | undefined)?.data,
          'id'
        ),
      }
    },
  }
}
