import { describe, expect, it, vi } from 'vitest'
import {
  createConsoleProvider,
  createMemoryProvider,
  createSms,
  type ConsoleProviderOptions,
} from '../src/index.js'

describe('memory provider', () => {
  it('keeps the sent messages', async () => {
    const outbox = createMemoryProvider()
    const sms = createSms({ provider: outbox, from: 'Acme' })

    expect(outbox.name).toBe('memory')
    expect(outbox.last()).toBeUndefined()
    expect(await sms.send({ to: '+33612345678', text: 'One' })).toEqual({
      messageId: 'memory-1',
    })
    expect(await sms.send({ to: '+33612345678', text: 'Two' })).toEqual({
      messageId: 'memory-2',
    })
    expect(outbox.sent.map(({ text }) => text)).toEqual(['One', 'Two'])
    expect(outbox.last()?.text).toBe('Two')

    outbox.clear()
    expect(outbox.sent).toEqual([])
    expect(outbox.last()).toBeUndefined()
    // Identifiers stay unique.
    expect(await sms.send({ to: '+33612345678', text: 'Three' })).toEqual({
      messageId: 'memory-3',
    })
  })
})

describe('console provider', () => {
  const send = async (options: ConsoleProviderOptions) => {
    const write = vi.fn()
    const sms = createSms({
      provider: createConsoleProvider({ ...options, write }),
      from: 'Acme',
    })
    const result = await sms.send({
      to: '+33612345678',
      text: '123456 is your login code.',
    })
    expect(result).toEqual({ messageId: undefined })
    expect(write).toHaveBeenCalledOnce()
    return write.mock.calls[0]?.[0] as string
  }

  it('prints the recipient and the sender, without the text by default', async () => {
    expect(await send({})).toBe('[sms] To: +33612345678\nFrom: Acme')
  })

  it('prints the text on demand', async () => {
    expect(await send({ text: true })).toBe(
      '[sms] To: +33612345678\nFrom: Acme\n\n123456 is your login code.'
    )
  })

  it('writes to console.log by default', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await createSms({ provider: createConsoleProvider(), from: 'Acme' }).send(
        {
          to: '+33612345678',
          text: 'Hi',
        }
      )
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[sms] To: +33612345678\nFrom: Acme'
      )
    } finally {
      log.mockRestore()
    }
  })
})
