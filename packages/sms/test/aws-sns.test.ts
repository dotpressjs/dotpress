import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSms, SmsSendError } from '../src/index.js'
import { signAwsRequest } from '../src/providers/aws-signature.js'
import {
  createSnsProvider,
  type SnsProviderOptions,
} from '../src/providers/aws-sns.js'
import { formOf, headersOf, mockFetch } from './fetch-mock.js'

const published = () =>
  new Response(
    `<PublishResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/">
  <PublishResult>
    <MessageId>94f20ce6-13c5-43a0-9a9e-ca52d816e90b</MessageId>
  </PublishResult>
  <ResponseMetadata>
    <RequestId>f187a3c1-376f-11df-8963-01868b7c937a</RequestId>
  </ResponseMetadata>
</PublishResponse>`,
    { status: 200, headers: { 'content-type': 'text/xml' } }
  )

const credentials = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
}

const setup = (
  from = 'Acme',
  options: Partial<SnsProviderOptions> = {},
  response: () => Response = published
) => {
  const fetchMock = mockFetch(response)
  const sms = createSms({
    provider: createSnsProvider({
      region: 'eu-west-3',
      credentials,
      fetch: fetchMock,
      ...options,
    }),
    from,
  })
  return { fetchMock, sms }
}

const message = { to: '+33612345678', text: '123456 is your code' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 36, 0))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('signAwsRequest()', () => {
  it('signs the post-x-www-form-urlencoded request of the AWS test suite', async () => {
    const headers = await signAwsRequest({
      url: 'https://example.amazonaws.com/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Param1=value1',
      region: 'us-east-1',
      service: 'service',
      credentials,
      date: new Date('2015-08-30T12:36:00Z'),
    })
    expect(headers).toEqual({
      'content-type': 'application/x-www-form-urlencoded',
      'x-amz-date': '20150830T123600Z',
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a',
    })
  })

  it('signs the session token of temporary credentials', async () => {
    const headers = await signAwsRequest({
      url: 'https://example.amazonaws.com/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Param1=value1',
      region: 'us-east-1',
      service: 'service',
      credentials: { ...credentials, sessionToken: 'TOKEN' },
      date: new Date('2015-08-30T12:36:00Z'),
    })
    expect(headers['x-amz-security-token']).toBe('TOKEN')
    expect(headers.authorization).toContain(
      'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,'
    )
  })
})

describe('Amazon SNS provider', () => {
  it('publishes a signed message to the phone number', async () => {
    const { fetchMock, sms } = setup()
    expect(sms.provider.name).toBe('aws-sns')
    expect(await sms.send(message)).toEqual({
      messageId: '94f20ce6-13c5-43a0-9a9e-ca52d816e90b',
    })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://sns.eu-west-3.amazonaws.com/')
    expect(init).toMatchObject({ method: 'POST' })
    expect(formOf(fetchMock)).toStrictEqual({
      Action: 'Publish',
      Version: '2010-03-31',
      PhoneNumber: '+33612345678',
      Message: '123456 is your code',
      'MessageAttributes.entry.1.Name': 'AWS.SNS.SMS.SMSType',
      'MessageAttributes.entry.1.Value.DataType': 'String',
      'MessageAttributes.entry.1.Value.StringValue': 'Transactional',
      'MessageAttributes.entry.2.Name': 'AWS.SNS.SMS.SenderID',
      'MessageAttributes.entry.2.Value.DataType': 'String',
      'MessageAttributes.entry.2.Value.StringValue': 'Acme',
    })
    expect(headersOf(fetchMock)).toEqual(
      await signAwsRequest({
        url: 'https://sns.eu-west-3.amazonaws.com/',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: init!.body as string,
        region: 'eu-west-3',
        service: 'sns',
        credentials,
        date: new Date(),
      })
    )
  })

  it('sends a sender number as the origination number', async () => {
    const { fetchMock, sms } = setup('+15005550006', {
      smsType: 'Promotional',
    })
    await sms.send(message)
    expect(formOf(fetchMock)).toMatchObject({
      'MessageAttributes.entry.1.Value.StringValue': 'Promotional',
      'MessageAttributes.entry.2.Name': 'AWS.MM.SMS.OriginationNumber',
      'MessageAttributes.entry.2.Value.StringValue': '+15005550006',
    })
  })

  it('gets the credentials of each message from a function', async () => {
    const provide = vi.fn(async () => ({ ...credentials, sessionToken: 'T1' }))
    const { fetchMock, sms } = setup('Acme', { credentials: provide })
    await sms.send(message)
    await sms.send(message)
    expect(provide).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock)['x-amz-security-token']).toBe('T1')
  })

  it('rejects invalid credentials returned by the function', async () => {
    const { fetchMock, sms } = setup('Acme', {
      credentials: async () => ({ accessKeyId: 'AKID' }) as never,
    })
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toHaveProperty(
      'message',
      'SMS not sent by the aws-sns provider: createSnsProvider(): the credentials returned by credentials() must have an accessKeyId and a secretAccessKey, and a string sessionToken if any.'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws the error of the API', async () => {
    const { sms } = setup(
      'Acme',
      {},
      () =>
        new Response(
          `<ErrorResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/">
  <Error>
    <Type>Sender</Type>
    <Code>InvalidParameter</Code>
    <Message>Invalid parameter: PhoneNumber Reason: &quot;+0&quot; is not valid &amp; &#x41;</Message>
  </Error>
  <RequestId>e3b2c1a0</RequestId>
</ErrorResponse>`,
          { status: 400, statusText: 'Bad Request' }
        )
    )
    const error = await sms.send(message).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SmsSendError)
    expect(error).toMatchObject({
      message:
        'SMS not sent by the aws-sns provider: 400 InvalidParameter: Invalid parameter: PhoneNumber Reason: "+0" is not valid & A',
      status: 400,
    })
  })

  it('throws the status without an XML error', async () => {
    const { sms } = setup(
      'Acme',
      {},
      () => new Response('', { status: 503, statusText: 'Service Unavailable' })
    )
    await expect(sms.send(message)).rejects.toThrow(
      'SMS not sent by the aws-sns provider: 503 Service Unavailable'
    )
  })

  it('checks its options', () => {
    const create = (options: Record<string, unknown>) =>
      createSnsProvider({
        region: 'eu-west-3',
        credentials,
        ...options,
      } as SnsProviderOptions)
    expect(() => create({ region: 'Paris' })).toThrow(
      new TypeError(
        'createSnsProvider(): region must be an AWS region, like eu-west-3.'
      )
    )
    expect(() => create({ region: undefined })).toThrow(
      new TypeError('createSnsProvider(): region must be a non-empty string.')
    )
    expect(() => create({ credentials: { accessKeyId: 'AKID' } })).toThrow(
      new TypeError(
        'createSnsProvider(): credentials must have an accessKeyId and a secretAccessKey, and a string sessionToken if any.'
      )
    )
    expect(() => create({ smsType: 'transactional' })).toThrow(
      new TypeError(
        'createSnsProvider(): smsType must be "Transactional" or "Promotional".'
      )
    )
    expect(() => create({ credential: credentials })).toThrow(
      new TypeError('createSnsProvider(): unknown option "credential".')
    )
  })
})
