import { describe, expect, it } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import {
  createTelnyxProvider,
  type TelnyxProviderOptions,
} from '../src/providers/telnyx.js'
import { bodyOf, headersOf, json, mockFetch } from './fetch-mock.js'

const sent = () =>
  json(200, { data: { id: '40385f64-5717-4562-b3fc-2c963f66afa6' } })

const setup = (
  options: Partial<TelnyxProviderOptions> = {},
  from = '+15551234567',
  response: () => Response = sent
) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createTelnyxProvider({
      apiKey: 'KEY123',
      fetch: fetchMock,
      ...options,
    }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+33612345678', text: '123456 is your code' }

describe('Telnyx provider', () => {
  it('posts the message to the Messaging API', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('telnyx')
    expect(await sms.send(message)).toEqual({
      messageId: '40385f64-5717-4562-b3fc-2c963f66afa6',
    })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.telnyx.com/v2/messages')
    expect(init).toMatchObject({ method: 'POST' })
    expect(headersOf(fetchMock)).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: 'Bearer KEY123',
    })
    expect(bodyOf(fetchMock)).toStrictEqual({
      from: '+15551234567',
      to: '+33612345678',
      text: '123456 is your code',
      type: 'SMS',
    })
  })

  it('throws the first error of the API', async () => {
    const { sms } = setup({}, '+15551234567', () =>
      json(422, {
        errors: [
          {
            code: '40310',
            title: 'Invalid to address',
            detail: 'The to address is invalid.',
          },
        ],
      })
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        'SMS not sent by the telnyx provider: 422 40310: The to address is invalid.',
      status: 422,
    })
  })

  it('throws the status without errors in the body', async () => {
    const { sms } = setup({}, '+15551234567', () =>
      json(401, {}, 'Unauthorized')
    )
    await expect(sms.send(message)).rejects.toThrow(
      'SMS not sent by the telnyx provider: 401 Unauthorized'
    )
  })

  it('checks its options', () => {
    const create = (options: Record<string, unknown>) =>
      createTelnyxProvider(options as unknown as TelnyxProviderOptions)
    expect(() => create({})).toThrow(
      new TypeError(
        'createTelnyxProvider(): apiKey must be a non-empty string.'
      )
    )
  })
})
