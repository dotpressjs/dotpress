/** Base class of the errors thrown by `@dotpress/sms`. */
export class SmsError extends Error {
  override name = 'SmsError'
}

/** Invalid message: phone number, sender, text, or a limit of the provider. */
export class SmsMessageError extends SmsError {
  override name = 'SmsMessageError'

  constructor(message: string) {
    super(`Invalid SMS: ${message}`)
  }
}

/** Options of `SmsSendError`. */
export interface SmsSendErrorOptions extends ErrorOptions {
  /** HTTP status of the provider API, if any. */
  status?: number | undefined
}

/** The provider failed to send a message. */
export class SmsSendError extends SmsError {
  override name = 'SmsSendError'
  /** HTTP status of the provider API, if any. */
  readonly status: number | undefined

  constructor(
    /** Name of the provider. */
    readonly provider: string,
    message: string,
    options: SmsSendErrorOptions = {}
  ) {
    const { status, ...errorOptions } = options
    super(`SMS not sent by the ${provider} provider: ${message}`, errorOptions)
    this.status = status
  }
}
