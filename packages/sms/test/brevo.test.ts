import { describe, expect, it } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import {
  createBrevoProvider,
  type BrevoProviderOptions,
} from '../src/providers/brevo.js'
import { bodyOf, headersOf, json, mockFetch } from './fetch-mock.js'

const created = () => json(201, { messageId: 1511882900176220 })

const setup = (from = 'Acme', response: () => Response = created) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createBrevoProvider({ apiKey: 'xkeysib-1', fetch: fetchMock }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+33612345678', text: '123456 est votre code.' }

describe('Brevo provider', () => {
  it('posts a transactional SMS', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('brevo')
    expect(await sms.send(message)).toEqual({ messageId: '1511882900176220' })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.brevo.com/v3/transactionalSMS/send')
    expect(init).toMatchObject({ method: 'POST' })
    expect(headersOf(fetchMock)).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': 'xkeysib-1',
    })
    expect(bodyOf(fetchMock)).toStrictEqual({
      sender: 'Acme',
      recipient: '33612345678',
      content: '123456 est votre code.',
      type: 'transactional',
      unicodeEnabled: false,
    })
  })

  it('enables Unicode for characters outside the GSM alphabet', async () => {
    const { fetchMock, sms } = setup()
    await sms.send({ ...message, text: '123456 : votre code pour l’hôtel' })
    expect(bodyOf(fetchMock).unicodeEnabled).toBe(true)
  })

  it('throws the error of the API', async () => {
    const { sms } = setup('Acme', () =>
      json(400, { code: 'not_enough_credits', message: 'Not enough credits' })
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        'SMS not sent by the brevo provider: 400 not_enough_credits: Not enough credits',
      status: 400,
    })
  })

  it('checks its options', () => {
    expect(() =>
      createBrevoProvider({ apiKey: '' } as BrevoProviderOptions)
    ).toThrow(
      new TypeError('createBrevoProvider(): apiKey must be a non-empty string.')
    )
  })
})
