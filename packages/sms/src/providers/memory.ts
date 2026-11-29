import type { SmsMessage } from '../message.js'
import type { SmsProvider } from '../sms.js'

/** Provider that keeps messages in memory, for tests. */
export interface MemoryProvider extends SmsProvider {
  /** Sent messages, oldest first. */
  readonly sent: readonly SmsMessage[]
  /** Last sent message. */
  last(): SmsMessage | undefined
  /** Forgets the sent messages. */
  clear(): void
}

/**
 * Creates a provider that keeps messages in memory instead of sending
 * them, for tests.
 *
 * ```ts
 * const outbox = createMemoryProvider()
 * const sms = createSms({ provider: outbox, from: 'Acme' })
 * // …
 * expect(outbox.last()?.text).toMatch(/^\d{6} is your login code/)
 * ```
 */
export const createMemoryProvider = (): MemoryProvider => {
  const sent: SmsMessage[] = []
  let count = 0

  return {
    name: 'memory',
    sent,
    send: async (message) => {
      sent.push(message)
      count += 1
      return { messageId: `memory-${count}` }
    },
    last: () => sent.at(-1),
    clear: () => {
      sent.length = 0
    },
  }
}
