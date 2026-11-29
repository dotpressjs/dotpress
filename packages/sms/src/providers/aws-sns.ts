import { isE164 } from '../message.js'
import type { SmsProvider } from '../sms.js'
import { signAwsRequest, type AwsCredentials } from './aws-signature.js'
import {
  checkHttpOptions,
  responseError,
  withCode,
  type HttpProviderOptions,
} from './http.js'

export type { AwsCredentials } from './aws-signature.js'

/**
 * Credentials, or a function returning them: a credential provider of the
 * AWS SDK fits (`fromNodeProviderChain()` of
 * `@aws-sdk/credential-providers`), called for each message.
 */
export type AwsCredentialsOption =
  AwsCredentials | (() => AwsCredentials | Promise<AwsCredentials>)

/** Options of `createSnsProvider()`. */
export interface SnsProviderOptions extends HttpProviderOptions {
  /** AWS region, like `eu-west-3`. */
  region: string
  credentials: AwsCredentialsOption
  /**
   * `AWS.SNS.SMS.SMSType`: `Transactional` (default) for critical messages
   * like login codes, `Promotional` for cheaper, less reliable delivery.
   */
  smsType?: 'Transactional' | 'Promotional' | undefined
  /** Base URL of the API. Defaults to `https://sns.<region>.amazonaws.com`. */
  baseUrl?: string | undefined
}

const LABEL = 'createSnsProvider()'
const SMS_TYPES = new Set(['Transactional', 'Promotional'])

const checkCredentials = (label: string, credentials: unknown) => {
  const { accessKeyId, secretAccessKey, sessionToken } = (credentials ??
    {}) as Partial<Record<keyof AwsCredentials, unknown>>
  if (
    typeof accessKeyId !== 'string' ||
    accessKeyId === '' ||
    typeof secretAccessKey !== 'string' ||
    secretAccessKey === '' ||
    (sessionToken !== undefined && typeof sessionToken !== 'string')
  ) {
    throw new TypeError(
      `${label} must have an accessKeyId and a secretAccessKey, and a string sessionToken if any.`
    )
  }
  return { accessKeyId, secretAccessKey, sessionToken } as AwsCredentials
}

const decodeXml = (text: string) =>
  text.replace(
    /&(lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/gi,
    (entity, name: string) => {
      const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[
        name.toLowerCase()
      ]
      if (named !== undefined) return named
      const code = name.toLowerCase().startsWith('#x')
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10)
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity
    }
  )

/** Text of the first element `tag` of an XML document, if any. */
const xmlText = (xml: string, tag: string) => {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return match?.[1] === undefined ? undefined : decodeXml(match[1])
}

/**
 * Creates a provider that sends messages with
 * [Amazon SNS](https://aws.amazon.com/sns/) (`Publish` to a phone number),
 * through `fetch` and requests signed with Web Crypto: no dependency, so
 * no AWS credential chain either: pass the credentials. A sender in E.164
 * format is sent as the origination number, any other one as the sender
 * ID; without one, SNS picks it.
 *
 * ```ts
 * const provider = createSnsProvider({
 *   region: 'eu-west-3',
 *   credentials: {
 *     accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
 *     secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
 *     sessionToken: process.env.AWS_SESSION_TOKEN,
 *   },
 * })
 * ```
 */
export const createSnsProvider = (options: SnsProviderOptions): SmsProvider => {
  const region = (options as Partial<SnsProviderOptions> | null)?.region
  const { values, baseUrl, fetch } = checkHttpOptions(
    LABEL,
    options,
    ['region'],
    `https://sns.${region}.amazonaws.com`,
    [],
    ['credentials', 'smsType']
  )
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(values.region)) {
    throw new TypeError(
      `${LABEL}: region must be an AWS region, like eu-west-3.`
    )
  }
  const { credentials, smsType = 'Transactional' } = values
  if (typeof credentials !== 'function') {
    checkCredentials(`${LABEL}: credentials`, credentials)
  }
  if (typeof smsType !== 'string' || !SMS_TYPES.has(smsType)) {
    throw new TypeError(
      `${LABEL}: smsType must be "Transactional" or "Promotional".`
    )
  }
  const url = `${baseUrl}/`

  return {
    name: 'aws-sns',
    send: async (message) => {
      const attributes = [
        ['AWS.SNS.SMS.SMSType', smsType],
        [
          isE164(message.from)
            ? 'AWS.MM.SMS.OriginationNumber'
            : 'AWS.SNS.SMS.SenderID',
          message.from,
        ],
      ]
      const body = new URLSearchParams({
        Action: 'Publish',
        Version: '2010-03-31',
        PhoneNumber: message.to,
        Message: message.text,
      })
      attributes.forEach(([name, value], index) => {
        const entry = `MessageAttributes.entry.${index + 1}`
        body.set(`${entry}.Name`, name)
        body.set(`${entry}.Value.DataType`, 'String')
        body.set(`${entry}.Value.StringValue`, value)
      })
      const bodyText = body.toString()

      const headers = await signAwsRequest({
        url,
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: bodyText,
        region: values.region,
        service: 'sns',
        credentials:
          typeof credentials === 'function'
            ? checkCredentials(
                `${LABEL}: the credentials returned by credentials()`,
                await (credentials as () => Promise<unknown>)()
              )
            : (credentials as AwsCredentials),
        date: new Date(),
      })
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: bodyText,
      })
      const xml = await response.text().catch(() => '')
      if (!response.ok) {
        // `<ErrorResponse><Error><Code>…</Code><Message>…</Message>`.
        const code = xmlText(xml, 'Code')
        throw responseError(
          'aws-sns',
          response,
          withCode(code, xmlText(xml, 'Message')) ?? code
        )
      }
      return { messageId: xmlText(xml, 'MessageId') }
    },
  }
}
