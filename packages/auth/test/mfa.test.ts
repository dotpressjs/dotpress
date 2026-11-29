import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  type AuthEvent,
  type AuthOptions,
  type MfaService,
  type StepUpService,
} from '../src/index.js'
import {
  createMemoryDataProvider,
  createMessageOutbox,
  generateTotp,
  type MemoryDataProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { keys, plainHasher } from './support.js'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}

const START = new Date('2030-01-01T10:00:00Z')

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
})

/** Moves the clock forward. */
const later = (seconds: number) =>
  vi.setSystemTime(new Date(Date.now() + seconds * 1000))

const setup = async (
  settings: Partial<AuthOptions> = {},
  users: MemoryUser[] = [ADA]
) => {
  const dataProvider: MemoryDataProvider = createMemoryDataProvider({ users })
  const outbox = createMessageOutbox()
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    messages: { send: outbox.send },
    secrets: { keys: [SECRET_KEY] },
    mfa: {
      totp: { issuer: 'Notes' },
      email: true,
      sms: true,
      recoveryCodes: true,
      trustedDevices: true,
    },
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  const services = auth as typeof auth & {
    mfa: MfaService
    stepUp: StepUpService
  }
  return { auth: services, fetch: fetch as Fetch, dataProvider, outbox, events }
}

const call = async (
  fetch: Fetch,
  method: string,
  path: string,
  body?: unknown,
  accessToken?: string
) => {
  const res = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  return { res, body: await res.json() }
}
const post = (fetch: Fetch, path: string, body: unknown, token?: string) =>
  call(fetch, 'POST', path, body, token)

const login = (fetch: Fetch, extra: Record<string, unknown> = {}) =>
  post(fetch, '/auth/login', {
    username: 'ada@example.com',
    password: 'correct horse',
    ...extra,
  })

/** Logs in without factor, and enrolls a TOTP factor. */
const enrollTotp = async (fetch: Fetch) => {
  const { accessToken } = (await login(fetch)).body
  const started = await post(
    fetch,
    '/auth/mfa/factors',
    { type: 'totp' },
    accessToken
  )
  expect(started.res.status).toBe(200)
  const { factorId, secret, otpauthUri } = started.body
  expect(otpauthUri).toContain('otpauth://totp/')
  const confirmed = await post(
    fetch,
    `/auth/mfa/factors/${factorId}/confirm`,
    { code: await generateTotp(secret) },
    accessToken
  )
  expect(confirmed.res.status).toBe(200)
  // A code is accepted once: the next one is of the next period.
  later(30)
  return {
    factorId: factorId as string,
    secret: secret as string,
    recoveryCodes: confirmed.body.recoveryCodes as string[],
    accessToken: accessToken as string,
  }
}

describe('login with a second factor', () => {
  it('asks a TOTP code, then starts a session whose amr has mfa', async () => {
    const { fetch } = await setup()
    const { secret, factorId } = await enrollTotp(fetch)

    const first = await login(fetch)
    expect(first.res.status).toBe(200)
    expect(first.body).toMatchObject({
      status: 'mfa_required',
      factors: [{ id: factorId, type: 'totp', primary: true }],
      recoveryCode: true,
    })
    expect(first.body.accessToken).toBeUndefined()

    const code = await generateTotp(secret)
    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken: first.body.challengeToken,
      method: 'totp',
      code,
    })
    expect(verified.res.status).toBe(200)
    expect(verified.body.status).toBe('authenticated')
    expect(decodeJwt(verified.body.accessToken).amr).toEqual(
      expect.arrayContaining(['pwd', 'otp', 'mfa'])
    )

    // The challenge is used, and the code too.
    const again = await post(fetch, '/auth/mfa/verify', {
      challengeToken: first.body.challengeToken,
      method: 'totp',
      code,
    })
    expect(again.body.error).toBe('INVALID_MFA_CHALLENGE')
    const other = (await login(fetch)).body
    const replayed = await post(fetch, '/auth/mfa/verify', {
      challengeToken: other.challengeToken,
      method: 'totp',
      code,
    })
    expect(replayed.res.status).toBe(400)
    expect(replayed.body.error).toBe('INVALID_CODE')
  })

  it('accepts the code of the previous period, not older', async () => {
    const { fetch } = await setup()
    const { secret } = await enrollTotp(fetch)
    const previous = await generateTotp(secret, new Date(Date.now() - 30_000))
    const old = await generateTotp(secret, new Date(Date.now() - 90_000))

    const { challengeToken } = (await login(fetch)).body
    const verify = (code: string) =>
      post(fetch, '/auth/mfa/verify', { challengeToken, method: 'totp', code })
    expect((await verify(old)).body.error).toBe('INVALID_CODE')
    // The previous period is the one of the enrollment: already used.
    const fresh = await generateTotp(secret)
    expect((await verify(previous)).body.error).toBe('INVALID_CODE')
    expect((await verify(fresh)).body.status).toBe('authenticated')
  })

  it('closes a challenge after 5 wrong codes, and when it expires', async () => {
    const { fetch } = await setup()
    const { secret } = await enrollTotp(fetch)

    const { challengeToken } = (await login(fetch)).body
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await post(fetch, '/auth/mfa/verify', {
        challengeToken,
        method: 'totp',
        code: '000000',
      })
      expect(wrong.body.error).toBe('INVALID_CODE')
    }
    const closed = await post(fetch, '/auth/mfa/verify', {
      challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
    })
    expect(closed.res.status).toBe(401)
    expect(closed.body.error).toBe('INVALID_MFA_CHALLENGE')

    const expiring = (await login(fetch)).body
    later(11 * 60)
    const expired = await post(fetch, '/auth/mfa/verify', {
      challengeToken: expiring.challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
    })
    expect(expired.body.error).toBe('INVALID_MFA_CHALLENGE')
  })

  it('sends a code to the verified address with required: always', async () => {
    const { fetch, outbox } = await setup({
      mfa: { required: 'always', email: true },
    })
    const first = (await login(fetch)).body
    expect(first).toMatchObject({
      status: 'mfa_required',
      factors: [{ id: 'account-email', type: 'email' }],
      recoveryCode: false,
    })

    const sent = await post(fetch, '/auth/mfa/send', {
      challengeToken: first.challengeToken,
      factorId: 'account-email',
    })
    expect(sent.res.status).toBe(200)
    const message = outbox.last('mfa_code', 'ada@example.com')!
    expect(message).toMatchObject({ channel: 'email', purpose: 'login' })

    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken: first.challengeToken,
      method: 'email',
      code: message.code,
    })
    expect(verified.body.status).toBe('authenticated')
    expect(decodeJwt(verified.body.accessToken).amr).toEqual(
      expect.arrayContaining(['pwd', 'email', 'mfa'])
    )
  })

  it('refuses a user without factor nor verified address', async () => {
    const { fetch } = await setup(
      { mfa: { required: 'always', email: true } },
      [{ ...ADA, emailVerified: false }]
    )
    const { res, body } = await login(fetch)
    expect(res.status).toBe(403)
    expect(body.error).toBe('MFA_ENROLLMENT_REQUIRED')
  })

  it('asks a second factor when beforeSession requests it', async () => {
    const { fetch } = await setup({
      mfa: { email: true },
      beforeSession: () => ({ requireMfa: true }),
    })
    const { body } = await login(fetch)
    expect(body.status).toBe('mfa_required')
  })

  it('accepts a recovery code once, of two parallel uses', async () => {
    const { fetch, events } = await setup()
    const { recoveryCodes } = await enrollTotp(fetch)
    expect(recoveryCodes).toHaveLength(10)

    const [a, b] = [(await login(fetch)).body, (await login(fetch)).body]
    const results = await Promise.all(
      [a, b].map(({ challengeToken }) =>
        post(fetch, '/auth/mfa/verify', {
          challengeToken,
          method: 'recovery_code',
          code: recoveryCodes[0],
        })
      )
    )
    expect(results.map(({ res }) => res.status).sort()).toEqual([200, 400])
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'mfa.recovery_code_used', remaining: 9 })
    )
  })
})

describe('options', () => {
  it('refuses mfa.sms with messages that deliver no SMS', () => {
    const options = {
      keys,
      issuer: 'https://api.example.com',
      dataProvider: createMemoryDataProvider(),
      secrets: { keys: [SECRET_KEY] as [typeof SECRET_KEY] },
      mfa: { sms: true },
    }
    const send = async () => {}
    expect(() =>
      createAuth({ ...options, messages: { send, channels: ['email'] } })
    ).toThrow('createAuth(): mfa.sms requires messages that deliver SMS')
    expect(() =>
      createAuth({ ...options, messages: { send, channels: ['email', 'sms'] } })
    ).not.toThrow()
  })
})

describe('trusted devices', () => {
  it('skips the second factor, until the factors change', async () => {
    const { fetch, outbox } = await setup()
    const { secret } = await enrollTotp(fetch)

    const first = (await login(fetch)).body
    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken: first.challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
      rememberDevice: true,
    })
    const { trustedDeviceToken, accessToken } = verified.body
    expect(trustedDeviceToken).toEqual(expect.any(String))

    const trusted = await login(fetch, { trustedDeviceToken })
    expect(trusted.body.status).toBe('authenticated')
    expect(decodeJwt(trusted.body.accessToken).amr).not.toContain('mfa')

    // A new factor revokes the devices.
    const sms = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'sms', phoneNumber: '+33612345678' },
      accessToken
    )
    const code = outbox.last('mfa_code', '+33612345678')!.code
    const confirmed = await post(
      fetch,
      `/auth/mfa/factors/${sms.body.factorId}/confirm`,
      { code, challengeToken: sms.body.challengeToken },
      accessToken
    )
    expect(confirmed.body).toEqual({ status: 'enrolled' })

    const after = await login(fetch, { trustedDeviceToken })
    expect(after.body.status).toBe('mfa_required')
    expect(after.body.factors).toHaveLength(2)
  })
})

describe('factors', () => {
  it('refuses a second TOTP factor, and needs a recent authentication', async () => {
    const { fetch } = await setup()
    const { secret } = await enrollTotp(fetch)
    const { challengeToken } = (await login(fetch)).body
    const { accessToken } = (
      await post(fetch, '/auth/mfa/verify', {
        challengeToken,
        method: 'totp',
        code: await generateTotp(secret),
      })
    ).body

    const twice = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'totp' },
      accessToken
    )
    expect(twice.res.status).toBe(409)
    expect(twice.body.error).toBe('MFA_FACTOR_ALREADY_ENROLLED')

    later(11 * 60)
    const stale = await post(fetch, '/auth/mfa/recovery-codes', {}, accessToken)
    expect(stale.body.error).toBe('REAUTHENTICATION_REQUIRED')
  })

  it('requires a second factor to change the password', async () => {
    const { fetch } = await setup()
    const { secret } = await enrollTotp(fetch)
    const first = (await login(fetch)).body
    const { trustedDeviceToken } = (
      await post(fetch, '/auth/mfa/verify', {
        challengeToken: first.challengeToken,
        method: 'totp',
        code: await generateTotp(secret),
        rememberDevice: true,
      })
    ).body
    const { accessToken } = (await login(fetch, { trustedDeviceToken })).body

    const change = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      accessToken
    )
    expect(change.res.status).toBe(403)
    expect(change.body.error).toBe('MFA_REQUIRED')
  })
})

describe('step-up', () => {
  it('records a second factor in the session, with a new token pair', async () => {
    const { fetch, dataProvider } = await setup()
    const { secret } = await enrollTotp(fetch)
    const first = (await login(fetch)).body
    const { trustedDeviceToken } = (
      await post(fetch, '/auth/mfa/verify', {
        challengeToken: first.challengeToken,
        method: 'totp',
        code: await generateTotp(secret),
        rememberDevice: true,
      })
    ).body
    later(30)
    const { accessToken } = (await login(fetch, { trustedDeviceToken })).body
    const sessionId = decodeJwt(accessToken).sid as string

    const wrong = await post(
      fetch,
      '/auth/step-up',
      { method: 'totp', code: '000000' },
      accessToken
    )
    expect(wrong.body.error).toBe('INVALID_CODE')

    const stepped = await post(
      fetch,
      '/auth/step-up',
      { method: 'totp', code: await generateTotp(secret) },
      accessToken
    )
    expect(stepped.res.status).toBe(200)
    expect(stepped.body.mfaVerifiedAt).toBe(new Date().toISOString())
    expect(decodeJwt(stepped.body.accessToken)).toMatchObject({
      sid: sessionId,
      amr: expect.arrayContaining(['pwd', 'otp', 'mfa']),
    })
    const session = await dataProvider.sessions!.find(sessionId)
    expect(session?.mfaVerifiedAt).toEqual(new Date())

    // The new token allows the password change.
    const change = await post(
      fetch,
      '/auth/password/change',
      { currentPassword: 'correct horse', newPassword: 'a brand new password' },
      stepped.body.accessToken
    )
    expect(change.res.status).toBe(200)
  })

  it('accepts a code by SMS with the challengeToken of its send, once', async () => {
    const { fetch, outbox } = await setup()
    const { accessToken } = (await login(fetch)).body
    const enrolled = (
      await post(
        fetch,
        '/auth/mfa/factors',
        { type: 'sms', phoneNumber: '+33612345678' },
        accessToken
      )
    ).body
    await post(
      fetch,
      `/auth/mfa/factors/${enrolled.factorId}/confirm`,
      {
        code: outbox.last('mfa_code', '+33612345678')!.code,
        challengeToken: enrolled.challengeToken,
      },
      accessToken
    )

    const sent = await post(fetch, '/auth/step-up/send', {}, accessToken)
    expect(sent.body).toMatchObject({ factorId: enrolled.factorId })
    const message = outbox.last('mfa_code', '+33612345678')!
    expect(message).toMatchObject({ channel: 'sms', purpose: 'step_up' })
    const stepUp = (challengeToken?: string) =>
      post(
        fetch,
        '/auth/step-up',
        { method: 'sms', code: message.code, challengeToken },
        accessToken
      )

    expect((await stepUp()).body.error).toBe('INVALID_CODE')
    const stepped = await stepUp(sent.body.challengeToken)
    expect(stepped.res.status).toBe(200)
    expect(decodeJwt(stepped.body.accessToken).amr).toEqual(
      expect.arrayContaining(['pwd', 'sms', 'mfa'])
    )
    expect((await stepUp(sent.body.challengeToken)).body.error).toBe(
      'INVALID_CODE'
    )
  })

  it('limits the codes sent per user', async () => {
    const { fetch } = await setup({
      rateLimits: { mfa: { sendCode: { max: 2, window: '15m' } } },
      mfa: { required: 'always', email: true },
    })
    const { challengeToken } = (await login(fetch)).body
    const send = () => post(fetch, '/auth/mfa/send', { challengeToken })
    expect((await send()).res.status).toBe(200)
    expect((await send()).res.status).toBe(200)
    expect((await send()).res.status).toBe(429)
  })
})
