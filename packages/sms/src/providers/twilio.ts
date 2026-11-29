import { basicAuth } from '../encoding.js'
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

/** Options of `createTwilioProvider()`. */
export interface TwilioProviderOptions extends HttpProviderOptions {
  /** Account SID: `AC…`. */
  accountSid: string
  /** Auth token of the account. Set it, or `apiKey` and `apiSecret`. */
  authToken?: string | undefined
  /** SID of an API key: `SK…`. */
  apiKey?: string | undefined
  /** Secret of the API key. */
  apiSecret?: string | undefined
  /** Base URL of the API. Defaults to `https://api.twilio.com`. */
  baseUrl?: string | undefined
}

const LABEL = 'createTwilioProvider()'
const DEFAULT_BASE_URL = 'https://api.twilio.com'

/**
 * Creates a provider that sends messages with the
 * [Twilio](https://www.twilio.com) Messaging API, through `fetch`: no
 * dependency.
 *
 * ```ts
 * const provider = createTwilioProvider({
 *   accountSid: process.env.TWILIO_ACCOUNT_SID!,
 *   authToken: process.env.TWILIO_AUTH_TOKEN!,
 * })
 * ```
 */
export const createTwilioProvider = (
  options: TwilioProviderOptions
): SmsProvider => {
  const { values, baseUrl, fetch } = checkHttpOptions(
    LABEL,
    options,
    ['accountSid'],
    DEFAULT_BASE_URL,
    ['authToken', 'apiKey', 'apiSecret']
  )
  const { accountSid, authToken, apiKey, apiSecret } = values
  const hasApiKey = apiKey !== undefined || apiSecret !== undefined
  if (authToken !== undefined && hasApiKey) {
    throw new TypeError(
      `${LABEL}: set authToken, or apiKey and apiSecret, not both.`
    )
  }
  if (
    authToken === undefined &&
    (apiKey === undefined || apiSecret === undefined)
  ) {
    throw new TypeError(`${LABEL}: set authToken, or apiKey and apiSecret.`)
  }
  const authorization =
    authToken === undefined
      ? basicAuth(apiKey!, apiSecret!)
      : basicAuth(accountSid, authToken)
  const url = `${baseUrl}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`

  return {
    name: 'twilio',
    send: async (message) => {
      const body = new URLSearchParams({
        To: message.to,
        From: message.from,
        Body: message.text,
      })
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          authorization,
        },
        body: body.toString(),
      })
      const result = await readJson(response)
      if (!response.ok) {
        throw responseError(
          'twilio',
          response,
          withCode(idOf(result, 'code'), stringOf(result, 'message'))
        )
      }
      return { messageId: stringOf(result, 'sid') }
    },
  }
}
