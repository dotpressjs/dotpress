import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import {
  createOvhcloudProvider,
  type OvhcloudProviderOptions,
} from '../src/providers/ovhcloud.js'
import { bodyOf, headersOf, json, mockFetch, textOf } from './fetch-mock.js'

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0)
const API_TIME = NOW / 1000 + 30
const JOBS_URL = 'https://eu.api.ovh.com/1.0/sms/sms-ab12345-1/jobs'

const created = (url: string) =>
  url.endsWith('/auth/time')
    ? json(200, API_TIME)
    : json(200, {
        ids: [264101589],
        invalidReceivers: [],
        validReceivers: ['+33612345678'],
        totalCreditsRemoved: 1,
      })

const setup = (
  from = 'Acme',
  response: (url: string) => Response = created,
  options: Partial<OvhcloudProviderOptions> = {}
) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createOvhcloudProvider({
      applicationKey: 'AK',
      applicationSecret: 'AS',
      consumerKey: 'CK',
      serviceName: 'sms-ab12345-1',
      fetch: fetchMock,
      ...options,
    }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+33612345678', text: '123456 est votre code.' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('OVHcloud provider', () => {
  it('posts a signed job, timestamped with the clock of the API', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('ovhcloud')
    expect(await sms.send(message)).toEqual({ messageId: '264101589' })

    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://eu.api.ovh.com/1.0/auth/time'
    )
    const [url, init] = fetchMock.mock.calls[1]!
    expect(url).toBe(JOBS_URL)
    expect(init).toMatchObject({ method: 'POST' })
    expect(bodyOf(fetchMock, 1)).toStrictEqual({
      message: '123456 est votre code.',
      receivers: ['+33612345678'],
      sender: 'Acme',
      charset: 'UTF-8',
      coding: '7bit',
      noStopClause: true,
    })
    const timestamp = String(API_TIME)
    const signature = createHash('sha1')
      .update(`AS+CK+POST+${JOBS_URL}+${textOf(fetchMock, 1)}+${timestamp}`)
      .digest('hex')
    expect(headersOf(fetchMock, 1)).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-ovh-application': 'AK',
      'x-ovh-consumer': 'CK',
      'x-ovh-timestamp': timestamp,
      'x-ovh-signature': `$1$${signature}`,
    })
  })

  it('reads the time of the API once', async () => {
    const { fetchMock, sms } = setup()
    await sms.send(message)
    vi.setSystemTime(NOW + 60_000)
    await sms.send(message)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(headersOf(fetchMock, 2)['x-ovh-timestamp']).toBe(
      String(API_TIME + 60)
    )
  })

  it('reads the time again after a failure', async () => {
    let fail = true
    const { fetchMock, sms } = setup('Acme', (url) =>
      url.endsWith('/auth/time') && fail
        ? new Response('', { status: 502, statusText: 'Bad Gateway' })
        : created(url)
    )
    await expect(sms.send(message)).rejects.toThrow(
      new SmsSendError(
        'ovhcloud',
        '502 cannot read the time of the API (https://eu.api.ovh.com/1.0/auth/time)',
        { status: 502 }
      )
    )
    fail = false
    expect(await sms.send(message)).toEqual({ messageId: '264101589' })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://eu.api.ovh.com/1.0/auth/time',
      'https://eu.api.ovh.com/1.0/auth/time',
      JOBS_URL,
    ])
  })

  it('sends in 8 bits outside the GSM alphabet, with the STOP clause on demand', async () => {
    const { fetchMock, sms } = setup('Acme', created, {
      noStopClause: false,
    })
    await sms.send({ ...message, text: 'Code de l’hôtel : 1234' })
    expect(bodyOf(fetchMock, 1)).toMatchObject({
      sender: 'Acme',
      coding: '8bit',
      noStopClause: false,
    })
  })

  it('uses another endpoint', async () => {
    const { fetchMock, sms } = setup('Acme', created, {
      baseUrl: 'https://ca.api.ovh.com/1.0/',
    })
    await sms.send(message)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://ca.api.ovh.com/1.0/auth/time',
      'https://ca.api.ovh.com/1.0/sms/sms-ab12345-1/jobs',
    ])
  })

  it('throws the error of the API', async () => {
    const { sms } = setup('Acme', (url) =>
      url.endsWith('/auth/time')
        ? json(200, API_TIME)
        : json(403, {
            errorCode: 'INVALID_CREDENTIAL',
            httpCode: '403 Forbidden',
            message: 'This credential is not valid',
          })
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        'SMS not sent by the ovhcloud provider: 403 This credential is not valid',
      status: 403,
    })
  })

  it('fails when the API refuses the recipient', async () => {
    const { sms } = setup('Acme', (url) =>
      url.endsWith('/auth/time')
        ? json(200, API_TIME)
        : json(200, {
            ids: [],
            invalidReceivers: ['+33612345678'],
            validReceivers: [],
            totalCreditsRemoved: 0,
          })
    )
    await expect(sms.send(message)).rejects.toThrow(
      new SmsSendError(
        'ovhcloud',
        'the API refused the recipient (invalidReceivers).',
        { status: 200 }
      )
    )
  })

  it('checks its options', () => {
    const create = (options: Record<string, unknown>) =>
      createOvhcloudProvider({
        applicationKey: 'AK',
        applicationSecret: 'AS',
        consumerKey: 'CK',
        serviceName: 'sms-ab12345-1',
        ...options,
      } as OvhcloudProviderOptions)
    expect(() => create({ consumerKey: undefined })).toThrow(
      new TypeError(
        'createOvhcloudProvider(): consumerKey must be a non-empty string.'
      )
    )
    expect(() => create({ noStopClause: 'yes' })).toThrow(
      new TypeError('createOvhcloudProvider(): noStopClause must be a boolean.')
    )
  })
})
