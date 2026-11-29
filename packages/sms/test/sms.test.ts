import { describe, expect, it, vi } from 'vitest'
import {
  createMemoryProvider,
  createSms,
  SmsMessageError,
  SmsSendError,
  type SendSmsOptions,
  type SmsOptions,
  type SmsProvider,
} from '../src/index.js'

const setup = () => {
  const outbox = createMemoryProvider()
  const logger = { info: vi.fn() }
  const sms = createSms({ provider: outbox, from: 'Acme', logger })
  return { outbox, logger, sms }
}

describe('createSms()', () => {
  it('sends a message through the provider', async () => {
    const { outbox, sms } = setup()
    expect(sms.provider).toBe(outbox)
    expect(
      await sms.send({ to: '+33612345678', text: '123456 is your code' })
    ).toEqual({ messageId: 'memory-1' })
    expect(outbox.sent).toEqual([
      { to: '+33612345678', from: 'Acme', text: '123456 is your code' },
    ])
    expect(Object.isFrozen(outbox.last())).toBe(true)
  })

  it('overrides the default sender per message', async () => {
    const { outbox, sms } = setup()
    await sms.send({ to: '+15005550006', text: 'Hi', from: '+15005550001' })
    expect(outbox.last()?.from).toBe('+15005550001')
  })

  it('logs the provider and the message ID, never the number nor the text', async () => {
    const { logger, sms } = setup()
    await sms.send({ to: '+33612345678', text: '123456 is your code' })
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      { provider: 'memory', messageId: 'memory-1' },
      'SMS sent'
    )
  })

  it('returns no message ID when the provider gives none', async () => {
    const sms = createSms({
      provider: { name: 'custom', send: async () => undefined },
      from: 'Acme',
    })
    expect(await sms.send({ to: '+33612345678', text: 'Hi' })).toEqual({
      messageId: undefined,
    })
  })

  it.each([
    ['without +', '33612345678'],
    ['with spaces', '+33 6 12 34 56 78'],
    ['starting with 0', '+0612345678'],
    ['too long', '+1234567890123456'],
    ['empty', ''],
  ])(
    'rejects a recipient %s, without the number in the error',
    async (_, to) => {
      const { outbox, sms } = setup()
      const error = await sms.send({ to, text: 'Hi' }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SmsMessageError)
      expect(error).toHaveProperty(
        'message',
        'Invalid SMS: to must be a phone number in E.164 format, like +33612345678.'
      )
      expect(outbox.sent).toEqual([])
    }
  )

  it('rejects an empty text and a sender on several lines', async () => {
    const { sms } = setup()
    await expect(sms.send({ to: '+33612345678', text: ' ' })).rejects.toThrow(
      new SmsMessageError('text is empty.')
    )
    await expect(
      sms.send({ to: '+33612345678', text: 'Hi', from: 'Acme\nInc' })
    ).rejects.toThrow(
      new SmsMessageError(
        'from must be a single line without control characters: "Acme\nInc".'
      )
    )
  })

  it('rejects invalid options with a TypeError', async () => {
    const { sms } = setup()
    const send = (options: unknown) => sms.send(options as SendSmsOptions)
    await expect(send(null)).rejects.toThrow(
      new TypeError('sms.send(): expected an object of options.')
    )
    await expect(
      send({ to: '+33612345678', text: 'Hi', subject: 'x' })
    ).rejects.toThrow(new TypeError('sms.send(): unknown option "subject".'))
    await expect(send({ to: 33612345678, text: 'Hi' })).rejects.toThrow(
      new TypeError('sms.send(): to must be a string.')
    )
    await expect(send({ to: '+33612345678' })).rejects.toThrow(
      new TypeError('sms.send(): text must be a string.')
    )
    await expect(
      send({ to: '+33612345678', text: 'Hi', from: '' })
    ).rejects.toThrow(
      new TypeError('sms.send(): from must be a non-empty string.')
    )
  })

  it('checks its options', () => {
    const provider = createMemoryProvider()
    const create = (options: unknown) => createSms(options as SmsOptions)
    expect(() => create({ provider, sender: 'Acme' })).toThrow(
      new TypeError('createSms(): unknown option "sender".')
    )
    expect(() => create({ provider: { send: async () => {} } })).toThrow(
      new TypeError(
        'createSms(): provider must have a name and a send() method.'
      )
    )
    expect(() => create({ provider })).toThrow(
      new TypeError('createSms(): from is required.')
    )
    expect(() => create({ provider, from: ' ' })).toThrow(
      new TypeError('createSms(): from must be a non-empty string.')
    )
    expect(() => create({ provider, logger: console.info })).toThrow(
      new TypeError('createSms(): logger must have an info() method.')
    )
  })

  it('wraps the errors of a provider in an SmsSendError', async () => {
    const cause = new Error('socket hang up')
    const provider: SmsProvider = {
      name: 'custom',
      send: async () => {
        throw cause
      },
    }
    const logger = { info: vi.fn() }
    const sms = createSms({ provider, from: 'Acme', logger })
    const error = await sms
      .send({ to: '+33612345678', text: 'Hi' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message: 'SMS not sent by the custom provider: socket hang up',
      provider: 'custom',
      status: undefined,
      cause,
    })
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('rethrows the errors of the package as they are', async () => {
    for (const thrown of [
      new SmsSendError('custom', '503 Service Unavailable', { status: 503 }),
      new SmsMessageError('custom accepts 1600 characters at most.'),
    ]) {
      const sms = createSms({
        provider: {
          name: 'custom',
          send: async () => {
            throw thrown
          },
        },
        from: 'Acme',
      })
      await expect(sms.send({ to: '+33612345678', text: 'Hi' })).rejects.toBe(
        thrown
      )
    }
  })
})
