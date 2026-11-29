import { describe, expect, it } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import {
  createTwilioProvider,
  type TwilioProviderOptions,
} from '../src/providers/twilio.js'
import { formOf, headersOf, json, mockFetch } from './fetch-mock.js'

const created = () => json(201, { sid: 'SM123', status: 'queued' })

const setup = (
  options: Partial<TwilioProviderOptions> = {},
  from = '+15005550006',
  response: () => Response = created
) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createTwilioProvider({
      accountSid: 'AC123',
      authToken: 'token',
      fetch: fetchMock,
      ...options,
    }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+33612345678', text: '123456 is your code' }

describe('Twilio provider', () => {
  it('posts the message to the Messages resource of the account', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('twilio')
    expect(await sms.send(message)).toEqual({ messageId: 'SM123' })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(
      'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json'
    )
    expect(init).toMatchObject({ method: 'POST' })
    expect(headersOf(fetchMock)).toEqual({
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${btoa('AC123:token')}`,
    })
    expect(formOf(fetchMock)).toStrictEqual({
      To: '+33612345678',
      From: '+15005550006',
      Body: '123456 is your code',
    })
  })

  it('authenticates with an API key', async () => {
    const { fetchMock, sms } = setup({
      authToken: undefined,
      apiKey: 'SK123',
      apiSecret: 'secret',
    })
    await sms.send(message)
    expect(headersOf(fetchMock).authorization).toBe(
      `Basic ${btoa('SK123:secret')}`
    )
  })

  it('throws the error of the API', async () => {
    const { sms } = setup({}, '+15005550006', () =>
      json(400, {
        code: 21211,
        message: "The 'To' number is not a valid phone number.",
        more_info: 'https://www.twilio.com/docs/errors/21211',
        status: 400,
      })
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        "SMS not sent by the twilio provider: 400 21211: The 'To' number is not a valid phone number.",
      provider: 'twilio',
      status: 400,
    })
  })

  it('throws the status without a JSON body', async () => {
    const { sms } = setup(
      {},
      '+15005550006',
      () =>
        new Response('<html>', {
          status: 503,
          statusText: 'Service Unavailable',
        })
    )
    await expect(sms.send(message)).rejects.toThrow(
      'SMS not sent by the twilio provider: 503 Service Unavailable'
    )
  })

  it('uses another base URL', async () => {
    const { fetchMock, sms } = setup({ baseUrl: 'http://localhost:8080/' })
    await sms.send(message)
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'http://localhost:8080/2010-04-01/Accounts/AC123/Messages.json'
    )
  })

  it('checks its options', () => {
    const create = (options: Record<string, unknown>) =>
      createTwilioProvider(options as unknown as TwilioProviderOptions)
    expect(() => create({ authToken: 'token' })).toThrow(
      new TypeError(
        'createTwilioProvider(): accountSid must be a non-empty string.'
      )
    )
    expect(() => create({ accountSid: 'AC123' })).toThrow(
      new TypeError(
        'createTwilioProvider(): set authToken, or apiKey and apiSecret.'
      )
    )
    expect(() => create({ accountSid: 'AC123', apiKey: 'SK123' })).toThrow(
      new TypeError(
        'createTwilioProvider(): set authToken, or apiKey and apiSecret.'
      )
    )
    expect(() =>
      create({ accountSid: 'AC123', authToken: 'token', apiKey: 'SK123' })
    ).toThrow(
      new TypeError(
        'createTwilioProvider(): set authToken, or apiKey and apiSecret, not both.'
      )
    )
    expect(() =>
      create({ accountSid: 'AC123', authToken: 'token', region: 'ie1' })
    ).toThrow(new TypeError('createTwilioProvider(): unknown option "region".'))
    expect(() =>
      create({ accountSid: 'AC123', authToken: 'token', baseUrl: 'ftp://x' })
    ).toThrow(
      new TypeError('createTwilioProvider(): baseUrl must be an http(s) URL.')
    )
    expect(() =>
      create({ accountSid: 'AC123', authToken: 'token', fetch: 'fetch' })
    ).toThrow(
      new TypeError('createTwilioProvider(): fetch must be a function.')
    )
  })
})
