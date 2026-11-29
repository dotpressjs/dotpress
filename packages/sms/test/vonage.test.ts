import { describe, expect, it } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import {
  createVonageProvider,
  type VonageProviderOptions,
} from '../src/providers/vonage.js'
import { bodyOf, headersOf, json, mockFetch } from './fetch-mock.js'

const accepted = () =>
  json(202, { message_uuid: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab' })

const setup = (
  from = 'Acme',
  response: () => Response = accepted,
  options: Partial<VonageProviderOptions> = {}
) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createVonageProvider({
      apiKey: 'key',
      apiSecret: 'secret',
      fetch: fetchMock,
      ...options,
    }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+447700900000', text: '123456 is your code' }

describe('Vonage provider', () => {
  it('posts the message to the Messages API, numbers without +', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('vonage')
    expect(await sms.send(message)).toEqual({
      messageId: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.nexmo.com/v1/messages')
    expect(init).toMatchObject({ method: 'POST' })
    expect(headersOf(fetchMock)).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Basic ${btoa('key:secret')}`,
    })
    expect(bodyOf(fetchMock)).toStrictEqual({
      message_type: 'text',
      channel: 'sms',
      to: '447700900000',
      from: 'Acme',
      text: '123456 is your code',
    })
  })

  it('removes the + of a sender number only', async () => {
    const { fetchMock, sms } = setup('+447700900001')
    await sms.send(message)
    await sms.send({ ...message, from: '+Acme' })
    expect(bodyOf(fetchMock, 0).from).toBe('447700900001')
    expect(bodyOf(fetchMock, 1).from).toBe('+Acme')
  })

  it('uses a regional endpoint', async () => {
    const { fetchMock, sms } = setup('Acme', accepted, {
      baseUrl: 'https://api-eu.vonage.com',
    })
    await sms.send(message)
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api-eu.vonage.com/v1/messages'
    )
  })

  it('throws the problem details of the API', async () => {
    const { sms } = setup('Acme', () =>
      json(422, {
        type: 'https://developer.vonage.com/api-errors/messages#1150',
        title: 'Invalid params',
        detail: 'The value of one or more parameters is invalid.',
        instance: 'bf0ca0bf927b3b52e3cb03217e1a1ddf',
      })
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        'SMS not sent by the vonage provider: 422 Invalid params: The value of one or more parameters is invalid.',
      status: 422,
    })
    const { sms: other } = setup('Acme', () =>
      json(401, { title: 'Unauthorized' })
    )
    await expect(other.send(message)).rejects.toThrow(
      'SMS not sent by the vonage provider: 401 Unauthorized'
    )
  })

  it('checks its options', () => {
    expect(() =>
      createVonageProvider({ apiKey: 'key' } as VonageProviderOptions)
    ).toThrow(
      new TypeError(
        'createVonageProvider(): apiSecret must be a non-empty string.'
      )
    )
  })
})
