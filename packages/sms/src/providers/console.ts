import type { SmsProvider } from '../sms.js'

/** Options of `createConsoleProvider()`. */
export interface ConsoleProviderOptions {
  /**
   * Also prints the text. Off by default: messages often contain secrets
   * (login codes).
   */
  text?: boolean | undefined
  /** Output function. Defaults to `console.log`. */
  write?: ((output: string) => void) | undefined
}

/**
 * Creates a provider that prints messages instead of sending them, for
 * development. Never use it as a fallback in production: messages would
 * be lost.
 */
export const createConsoleProvider = (
  options: ConsoleProviderOptions = {}
): SmsProvider => {
  const { text = false, write = (output) => console.log(output) } = options

  return {
    name: 'console',
    send: async (message) => {
      const lines = [`[sms] To: ${message.to}`, `From: ${message.from}`]
      if (text) lines.push('', message.text)
      write(lines.join('\n'))
    },
  }
}
