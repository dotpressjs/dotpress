import { describe, expectTypeOf, it } from 'vitest'
import {
  createMemoryProvider,
  createSms,
  type SmsClient,
} from '../src/index.js'

/** `SmsSender` of `@dotpress/auth/messages`, copied: no dependency. */
interface SmsSender {
  send(message: { to: string; text: string }): Promise<unknown>
}

// Type-level tests, checked by `tsc -p tsconfig.test.json`.
describe('types', () => {
  it('fits the SmsSender of @dotpress/auth/messages', () => {
    const sms = createSms({ provider: createMemoryProvider(), from: 'Acme' })
    expectTypeOf(sms).toEqualTypeOf<SmsClient>()
    expectTypeOf(sms).toExtend<SmsSender>()
  })

  it('requires the recipient and the text', () => {
    const sms = createSms({ provider: createMemoryProvider(), from: 'Acme' })
    void (() => {
      void sms.send({ to: '+33612345678', text: 'Hi', from: 'Other' })
      // @ts-expect-error: from is required
      void createSms({ provider: createMemoryProvider() })
      // @ts-expect-error: text is required
      void sms.send({ to: '+33612345678' })
      // @ts-expect-error: unknown option
      void sms.send({ to: '+33612345678', text: 'Hi', subject: 'x' })
    })
  })
})
