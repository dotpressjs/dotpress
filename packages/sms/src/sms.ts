import { SmsError, SmsSendError } from './errors.js'
import {
  checkKeys,
  checkRecipient,
  checkSender,
  checkText,
  type SmsMessage,
} from './message.js'

/** Result of a provider. */
export interface ProviderResult {
  /** Identifier of the message given by the provider, if any. */
  messageId?: string | undefined
}

/**
 * Sends messages: SMS API, test outbox… Throw an `SmsSendError` on
 * failure, or an `SmsMessageError` for a message the provider cannot send;
 * other errors are wrapped in an `SmsSendError`.
 */
export interface SmsProvider {
  /** Name used in errors and logs, like `twilio`. */
  readonly name: string
  send(message: SmsMessage): Promise<ProviderResult | void>
}

/** Logger of the SMS client. A Dotpress or Pino logger fits. */
export interface SmsLogger {
  info(data: object, message: string): void
}

/** Options of `createSms()`. */
export interface SmsOptions {
  provider: SmsProvider
  /**
   * Default sender: a phone number in E.164 format, a short code or an
   * alphanumeric sender ID (`Acme`), as accepted by the provider.
   */
  from: string
  /**
   * Logs each sent message: provider and message ID, never the phone
   * number nor the text.
   */
  logger?: SmsLogger | undefined
}

/** Options of `sms.send()`. */
export interface SendSmsOptions {
  /** Phone number of the recipient, in E.164 format: `+33612345678`. */
  to: string
  text: string
  /** Overrides the default sender. */
  from?: string | undefined
}

/** Result of a sent message. */
export interface SendResult {
  /** Identifier of the message given by the provider, if any. */
  readonly messageId: string | undefined
}

/** Sends SMS through a provider (`createSms()`). */
export interface SmsClient {
  readonly provider: SmsProvider
  send(options: SendSmsOptions): Promise<SendResult>
}

const OPTIONS = new Set(['provider', 'from', 'logger'])
const SEND_OPTIONS = new Set(['to', 'text', 'from'])

/**
 * Creates an SMS client: checks the messages and sends them through a
 * provider. It fits the `sms` option of `createAuthMessages()` of
 * `@dotpress/auth/messages`.
 *
 * ```ts
 * const sms = createSms({
 *   provider: createTwilioProvider({ accountSid, authToken }),
 *   from: '+15005550006',
 * })
 * await sms.send({ to: '+33612345678', text: 'Your code is 123456' })
 * ```
 */
export const createSms = (options: SmsOptions): SmsClient => {
  const { provider, from, logger } = checkKeys(
    'createSms()',
    options,
    OPTIONS
  ) as Partial<SmsOptions>
  if (
    typeof provider?.name !== 'string' ||
    provider.name === '' ||
    typeof provider.send !== 'function'
  ) {
    throw new TypeError(
      'createSms(): provider must have a name and a send() method.'
    )
  }
  if (logger !== undefined && typeof logger?.info !== 'function') {
    throw new TypeError('createSms(): logger must have an info() method.')
  }
  if (from === undefined) {
    throw new TypeError('createSms(): from is required.')
  }
  const defaultFrom = checkSender('createSms()', from)

  return Object.freeze({
    provider,
    send: async (sendOptions: SendSmsOptions): Promise<SendResult> => {
      const values = checkKeys('sms.send()', sendOptions, SEND_OPTIONS)
      const message: SmsMessage = Object.freeze({
        to: checkRecipient('sms.send()', values.to),
        from:
          values.from === undefined
            ? defaultFrom
            : checkSender('sms.send()', values.from),
        text: checkText('sms.send()', values.text),
      })

      let result: ProviderResult | void
      try {
        result = await provider.send(message)
      } catch (error) {
        // Send errors, and limits of the provider (SmsMessageError).
        if (error instanceof SmsError) throw error
        throw new SmsSendError(
          provider.name,
          error instanceof Error ? error.message : String(error),
          { cause: error }
        )
      }

      const messageId =
        typeof result?.messageId === 'string' ? result.messageId : undefined
      logger?.info({ provider: provider.name, messageId }, 'SMS sent')
      return { messageId }
    },
  })
}
