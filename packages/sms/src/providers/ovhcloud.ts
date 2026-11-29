import { isGsm7, sha1Hex } from '../encoding.js'
import { SmsSendError } from '../errors.js'
import type { SmsProvider } from '../sms.js'
import {
  checkHttpOptions,
  readJson,
  responseError,
  stringOf,
  type HttpProviderOptions,
} from './http.js'

/** Options of `createOvhcloudProvider()`. */
export interface OvhcloudProviderOptions extends HttpProviderOptions {
  /** Application key of the API credentials. */
  applicationKey: string
  /** Application secret of the API credentials. */
  applicationSecret: string
  /** Consumer key, allowed to call `POST /sms/{serviceName}/jobs`. */
  consumerKey: string
  /** SMS account: `sms-ab12345-1`. */
  serviceName: string
  /**
   * Leaves out the STOP clause that OVHcloud adds to commercial messages.
   * Defaults to `true`: messages are transactional (login codes). Set it
   * to `false` for marketing messages.
   */
  noStopClause?: boolean | undefined
  /**
   * Base URL of the API. Defaults to `https://eu.api.ovh.com/1.0`;
   * Canada: `https://ca.api.ovh.com/1.0`.
   */
  baseUrl?: string | undefined
}

const LABEL = 'createOvhcloudProvider()'
const DEFAULT_BASE_URL = 'https://eu.api.ovh.com/1.0'

/** Identifiers of the created messages: `{ ids: [123] }`. */
const idOf = (result: unknown) => {
  const ids = (result as { ids?: unknown } | undefined)?.ids
  const id: unknown = Array.isArray(ids) ? ids[0] : undefined
  return typeof id === 'number' || typeof id === 'string'
    ? String(id)
    : undefined
}

/**
 * Creates a provider that sends messages with the SMS API of
 * [OVHcloud](https://www.ovhcloud.com), through `fetch`: no dependency.
 * Requests are signed with the application secret and the consumer key;
 * their timestamp follows the clock of the API (`/auth/time`, read once).
 *
 * ```ts
 * const provider = createOvhcloudProvider({
 *   applicationKey: process.env.OVH_APPLICATION_KEY!,
 *   applicationSecret: process.env.OVH_APPLICATION_SECRET!,
 *   consumerKey: process.env.OVH_CONSUMER_KEY!,
 *   serviceName: 'sms-ab12345-1',
 * })
 * ```
 */
export const createOvhcloudProvider = (
  options: OvhcloudProviderOptions
): SmsProvider => {
  const { values, baseUrl, fetch } = checkHttpOptions(
    LABEL,
    options,
    ['applicationKey', 'applicationSecret', 'consumerKey', 'serviceName'],
    DEFAULT_BASE_URL,
    [],
    ['noStopClause']
  )
  const { applicationKey, applicationSecret, consumerKey, serviceName } = values
  const { noStopClause = true } = values
  if (typeof noStopClause !== 'boolean') {
    throw new TypeError(`${LABEL}: noStopClause must be a boolean.`)
  }
  const url = `${baseUrl}/sms/${encodeURIComponent(serviceName)}/jobs`

  // Difference between the clock of the API and the local one, in
  // seconds: the API rejects signatures with a timestamp too far off.
  let timeDelta: Promise<number> | undefined
  const readTimeDelta = async () => {
    const response = await fetch(`${baseUrl}/auth/time`, {
      headers: { accept: 'application/json' },
    })
    const time = await readJson(response)
    if (!response.ok || typeof time !== 'number') {
      throw responseError(
        'ovhcloud',
        response,
        `cannot read the time of the API (${baseUrl}/auth/time)`
      )
    }
    return time - Math.floor(Date.now() / 1000)
  }

  return {
    name: 'ovhcloud',
    send: async (message) => {
      timeDelta ??= readTimeDelta().catch((error: unknown) => {
        // Read again by the next message.
        timeDelta = undefined
        throw error
      })
      const timestamp = String(
        Math.floor(Date.now() / 1000) + (await timeDelta)
      )
      const body = JSON.stringify({
        message: message.text,
        receivers: [message.to],
        sender: message.from,
        charset: 'UTF-8',
        coding: isGsm7(message.text) ? '7bit' : '8bit',
        noStopClause,
      })
      const signature = await sha1Hex(
        [applicationSecret, consumerKey, 'POST', url, body, timestamp].join('+')
      )
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-ovh-application': applicationKey,
          'x-ovh-consumer': consumerKey,
          'x-ovh-timestamp': timestamp,
          'x-ovh-signature': `$1$${signature}`,
        },
        body,
      })
      const result = await readJson(response)
      if (!response.ok) {
        throw responseError('ovhcloud', response, stringOf(result, 'message'))
      }
      const messageId = idOf(result)
      if (messageId === undefined) {
        // `{ ids: [], invalidReceivers: ['+33…'] }`.
        throw new SmsSendError(
          'ovhcloud',
          'the API refused the recipient (invalidReceivers).',
          { status: response.status }
        )
      }
      return { messageId }
    },
  }
}
