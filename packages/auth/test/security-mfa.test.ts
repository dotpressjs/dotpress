// Regression tests of the security review of the second factors and the
// passkeys (M1, M4, M7, M10 and the Low findings).
import { createRouter } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256, toBase64Url } from '../src/core/secrets.js'
import {
  authPlugin,
  createAuth,
  requireAuth,
  requireRecentAuth,
  type AuthOptions,
} from '../src/index.js'
import { createPasskeys } from '../src/passkeys/index.js'
import {
  createMemoryDataProvider,
  createMessageOutbox,
  createVirtualAuthenticator,
  generateTotp,
  type MemoryUser,
  type VirtualAuthenticator,
} from '../src/testing/index.js'
import { keys, plainHasher } from './support.js'

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const RP_ID = 'example.com'
const ORIGIN = 'https://app.example.com'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@example.com',
  email: 'ada@example.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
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
  const dataProvider = createMemoryDataProvider({ users })
  const outbox = createMessageOutbox()
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    messages: { send: outbox.send },
    links: { baseUrl: ORIGIN },
    redirects: { allowed: [ORIGIN] },
    secrets: { keys: [SECRET_KEY] },
    ...settings,
  })
  const router = createRouter()
  router.defineRoute({
    method: 'delete',
    path: '/projects/1',
    middlewares: [requireAuth, requireRecentAuth({ maxAge: '10m' })],
    handler: () => ({ deleted: true }),
  })
  const { fetch } = await createTestApp({
    routers: [router],
    plugins: [authPlugin(auth)],
  })
  return { auth, fetch: fetch as Fetch, dataProvider, outbox }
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
    username: ADA.username,
    password: 'correct horse',
    ...extra,
  })

/** Enrolls a TOTP factor with a session, and moves to the next period. */
const enrollTotp = async (fetch: Fetch, accessToken: string) => {
  const started = await post(
    fetch,
    '/auth/mfa/factors',
    { type: 'totp' },
    accessToken
  )
  expect(started.body).toMatchObject({ factorId: expect.any(String) })
  const confirmed = await post(
    fetch,
    `/auth/mfa/factors/${started.body.factorId}/confirm`,
    { code: await generateTotp(started.body.secret) },
    accessToken
  )
  expect(confirmed.body.status).toBe('enrolled')
  later(30)
  return {
    factorId: started.body.factorId as string,
    secret: started.body.secret as string,
    recoveryCodes: confirmed.body.recoveryCodes as string[] | undefined,
  }
}

/** Registers a passkey with a session. */
const registerPasskey = async (
  fetch: Fetch,
  accessToken: string,
  authenticator: VirtualAuthenticator = createVirtualAuthenticator({
    rpId: RP_ID,
    origin: ORIGIN,
  })
) => {
  const options = await post(
    fetch,
    '/auth/passkeys/registration/options',
    {},
    accessToken
  )
  const registered = await post(
    fetch,
    '/auth/passkeys/registration',
    {
      challengeToken: options.body.challengeToken,
      response: await authenticator.createCredential(options.body.options),
    },
    accessToken
  )
  expect(registered.res.status).toBe(200)
  return { authenticator, registered }
}

/** A passwordless login. */
const passkeyLogin = async (
  fetch: Fetch,
  authenticator: VirtualAuthenticator,
  userVerification = true
) => {
  const options = await post(fetch, '/auth/passkeys/login/options', {})
  return post(fetch, '/auth/passkeys/login', {
    challengeToken: options.body.challengeToken,
    response: await authenticator.getAssertion(options.body.options, {
      userVerification,
    }),
  })
}

const passkeys = (userVerification: 'required' | 'preferred' = 'required') =>
  createPasskeys({
    rpName: 'Notes',
    rpId: RP_ID,
    origins: [ORIGIN],
    userVerification,
  })

describe('M1: factor management needs a recent second factor', () => {
  it('the first factor revokes the sessions opened before it', async () => {
    const { fetch, dataProvider } = await setup({
      mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
    })
    // A session of the password, opened before the enrollment.
    const attacker = (await login(fetch)).body
    const victim = (await login(fetch)).body
    const { factorId, recoveryCodes } = await enrollTotp(
      fetch,
      victim.accessToken
    )
    expect(recoveryCodes).toHaveLength(10)

    const removed = await call(
      fetch,
      'DELETE',
      `/auth/mfa/factors/${factorId}`,
      undefined,
      attacker.accessToken
    )
    expect(removed.res.status).toBe(401)
    expect(dataProvider.tables.mfaFactors.size).toBe(1)
    const session = await dataProvider.sessions!.find(
      decodeJwt(attacker.accessToken).sid as string
    )
    expect(session?.revokedReason).toBe('mfa_enabled')

    // The enrolling session keeps its access, as a second factor.
    const own = await dataProvider.sessions!.find(
      decodeJwt(victim.accessToken).sid as string
    )
    expect(own?.revokedAt ?? null).toBeNull()
    expect(own?.mfaVerifiedAt).toBeInstanceOf(Date)
  })

  it('a session without second factor cannot remove nor add one', async () => {
    const { fetch, dataProvider } = await setup({
      mfa: { totp: { issuer: 'Notes' }, sms: true, trustedDevices: true },
    })
    const { factorId, secret } = await enrollTotp(
      fetch,
      (await login(fetch)).body.accessToken
    )
    const challenge = (await login(fetch)).body
    const { trustedDeviceToken } = (
      await post(fetch, '/auth/mfa/verify', {
        challengeToken: challenge.challengeToken,
        method: 'totp',
        code: await generateTotp(secret),
        rememberDevice: true,
      })
    ).body
    // A password and a trusted device: one factor in this session.
    const session = (await login(fetch, { trustedDeviceToken })).body
    expect(decodeJwt(session.accessToken).amr).toEqual(['pwd'])

    const removed = await call(
      fetch,
      'DELETE',
      `/auth/mfa/factors/${factorId}`,
      undefined,
      session.accessToken
    )
    expect(removed.res.status).toBe(403)
    expect(removed.body).toMatchObject({
      error: 'MFA_REQUIRED',
      data: { maxAgeSeconds: 600 },
    })
    const added = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'sms', phoneNumber: '+33612345678' },
      session.accessToken
    )
    expect(added.body.error).toBe('MFA_REQUIRED')
    const codes = await post(
      fetch,
      '/auth/mfa/recovery-codes',
      {},
      session.accessToken
    )
    expect(codes.body.error).toBe('MFA_REQUIRED')
    expect(dataProvider.tables.mfaFactors.size).toBe(1)

    // A step-up with the factor allows it.
    later(30)
    const stepped = await post(
      fetch,
      '/auth/step-up',
      { method: 'totp', code: await generateTotp(secret) },
      session.accessToken
    )
    expect(stepped.res.status).toBe(200)
    const allowed = await call(
      fetch,
      'DELETE',
      `/auth/mfa/factors/${factorId}`,
      undefined,
      stepped.body.accessToken
    )
    expect(allowed.res.status).toBe(200)
  })

  it('a passkey counts as a second factor for the passkey routes', async () => {
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' }, trustedDevices: true },
      passkeys: passkeys(),
    })
    const first = (await login(fetch)).body
    const { authenticator } = await registerPasskey(fetch, first.accessToken)
    const challenge = (await login(fetch)).body
    expect(challenge).toMatchObject({ status: 'mfa_required', passkey: true })
    const options = await post(fetch, '/auth/mfa/passkey/options', {
      challengeToken: challenge.challengeToken,
    })
    const { trustedDeviceToken } = (
      await post(fetch, '/auth/mfa/verify', {
        challengeToken: challenge.challengeToken,
        method: 'passkey',
        response: await authenticator.getAssertion(options.body.options),
        rememberDevice: true,
      })
    ).body
    const session = (await login(fetch, { trustedDeviceToken })).body
    expect(session.status).toBe('authenticated')

    const registration = await post(
      fetch,
      '/auth/passkeys/registration/options',
      {},
      session.accessToken
    )
    expect(registration.body.error).toBe('MFA_REQUIRED')
    const totp = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'totp' },
      session.accessToken
    )
    expect(totp.body.error).toBe('MFA_REQUIRED')
  })

  it('a double-submitted confirmation enrolls one factor and one set of codes', async () => {
    const { fetch, dataProvider } = await setup({
      mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
    })
    const { accessToken } = (await login(fetch)).body
    const started = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'totp' },
      accessToken
    )
    const code = await generateTotp(started.body.secret)
    const confirmations = await Promise.all(
      [1, 2].map(() =>
        post(
          fetch,
          `/auth/mfa/factors/${started.body.factorId}/confirm`,
          { code },
          accessToken
        )
      )
    )
    expect(confirmations.map(({ res }) => res.status).sort()).toEqual([
      200, 400,
    ])
    const verified = [...dataProvider.tables.mfaFactors.values()].filter(
      (factor) => factor.verifiedAt !== null
    )
    expect(verified).toHaveLength(1)
    expect(dataProvider.tables.recoveryCodes.size).toBe(10)
  })
})

describe('M10: each try takes an attempt before its code is checked', () => {
  it('checks at most maxAttempts of parallel wrong codes', async () => {
    const { fetch } = await setup({ mfa: { totp: { issuer: 'Notes' } } })
    await enrollTotp(fetch, (await login(fetch)).body.accessToken)
    const challenge = (await login(fetch)).body
    const guesses = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        post(fetch, '/auth/mfa/verify', {
          challengeToken: challenge.challengeToken,
          method: 'totp',
          code: String(100000 + i),
        })
      )
    )
    const errors = guesses.map(({ body }) => body.error)
    expect(errors.filter((error) => error === 'INVALID_CODE')).toHaveLength(5)
    expect(
      errors.filter((error) => error === 'INVALID_MFA_CHALLENGE')
    ).toHaveLength(4)
  })

  it('limits the wrong codes of a user across challenges', async () => {
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' } },
      rateLimits: {
        mfa: { verify: { max: 3, window: '15m', count: 'failures' } },
      },
    })
    const session = (await login(fetch)).body
    const { secret } = await enrollTotp(fetch, session.accessToken)
    const wrong = async () =>
      post(fetch, '/auth/mfa/verify', {
        challengeToken: (await login(fetch)).body.challengeToken,
        method: 'totp',
        code: '000000',
      })
    for (let i = 0; i < 3; i++) {
      expect((await wrong()).body.error).toBe('INVALID_CODE')
    }
    expect((await wrong()).res.status).toBe(429)

    // The wrong codes of a step-up count too.
    const stepUp = await post(
      fetch,
      '/auth/step-up',
      { method: 'totp', code: '000000' },
      session.accessToken
    )
    expect(stepUp.res.status).toBe(429)
    later(16 * 60)
    const challenge = (await login(fetch)).body
    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken: challenge.challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
    })
    expect(verified.body.status).toBe('authenticated')
  })

  it('a step-up code allows maxAttempts tries', async () => {
    const { fetch, outbox } = await setup({
      mfa: { email: true },
      rateLimits: { stepUp: { user: false }, mfa: { verify: false } },
    })
    const { accessToken } = (await login(fetch)).body
    const started = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'email' },
      accessToken
    )
    await post(
      fetch,
      `/auth/mfa/factors/${started.body.factorId}/confirm`,
      {
        code: outbox.last('mfa_code', ADA.email!)!.code,
        challengeToken: started.body.challengeToken,
      },
      accessToken
    )
    const sent = await post(fetch, '/auth/step-up/send', {}, accessToken)
    const code = outbox.last('mfa_code', ADA.email!)!.code
    const stepUp = (value: string) =>
      post(
        fetch,
        '/auth/step-up',
        {
          method: 'email',
          code: value,
          challengeToken: sent.body.challengeToken,
        },
        accessToken
      )
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++) {
      expect((await stepUp(wrong)).body.error).toBe('INVALID_CODE')
    }
    expect((await stepUp(code)).body.error).toBe('INVALID_CODE')
  })
})

describe('M4: a passkey without user verification is one factor', () => {
  it('is not the second factor of its own login', async () => {
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' } },
      passkeys: passkeys('preferred'),
    })
    const session = (await login(fetch)).body
    const { authenticator } = await registerPasskey(fetch, session.accessToken)

    const first = await passkeyLogin(fetch, authenticator, false)
    expect(first.res.status).toBe(403)
    expect(first.body.error).toBe('MFA_ENROLLMENT_REQUIRED')
  })

  it('a challenge after a passkey login offers no passkey', async () => {
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' } },
      passkeys: passkeys('preferred'),
    })
    const session = (await login(fetch)).body
    const { authenticator } = await registerPasskey(fetch, session.accessToken)
    await enrollTotp(fetch, session.accessToken)

    const first = await passkeyLogin(fetch, authenticator, false)
    expect(first.body).toMatchObject({ status: 'mfa_required', passkey: false })
    const options = await post(fetch, '/auth/mfa/passkey/options', {
      challengeToken: first.body.challengeToken,
    })
    expect(options.body.error).toBe('PASSKEY_NOT_FOUND')

    // A passkey challenge of a password login, answered for this one.
    const other = (await login(fetch)).body
    const otherOptions = await post(fetch, '/auth/mfa/passkey/options', {
      challengeToken: other.challengeToken,
    })
    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken: first.body.challengeToken,
      method: 'passkey',
      response: await authenticator.getAssertion(otherOptions.body.options, {
        userVerification: false,
      }),
    })
    expect(verified.body.error).toBe('INVALID_CODE')
  })

  it('a step-up with the passkey of the session records no second factor', async () => {
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' }, required: () => false },
      passkeys: passkeys('preferred'),
    })
    const { authenticator } = await registerPasskey(
      fetch,
      (await login(fetch)).body.accessToken
    )
    const session = (await passkeyLogin(fetch, authenticator, false)).body
    expect(decodeJwt(session.accessToken).amr).toEqual(['hwk'])

    const options = await post(
      fetch,
      '/auth/step-up/passkey/options',
      {},
      session.accessToken
    )
    const stepped = await post(
      fetch,
      '/auth/step-up',
      {
        method: 'passkey',
        challengeToken: options.body.challengeToken,
        response: await authenticator.getAssertion(options.body.options, {
          userVerification: false,
        }),
      },
      session.accessToken
    )
    expect(stepped.res.status).toBe(200)
    expect(stepped.body.mfaVerifiedAt).toBeUndefined()
    expect(decodeJwt(stepped.body.accessToken).amr).not.toContain('mfa')
  })
})

describe('M7: SMS enrollment', () => {
  it('needs a verified address', async () => {
    const { fetch, outbox } = await setup({
      signUp: true,
      mfa: { totp: { issuer: 'Notes' }, sms: true },
    })
    const account = (
      await post(fetch, '/auth/sign-up', {
        email: 'throwaway@example.com',
        password: 'a long password',
      })
    ).body
    expect(account.status).toBe('authenticated')
    const started = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'sms', phoneNumber: '+33612345678' },
      account.accessToken
    )
    expect(started.res.status).toBe(403)
    expect(started.body.error).toBe('EMAIL_NOT_VERIFIED')
    expect(outbox.messages.filter((m) => m.to === '+33612345678')).toEqual([])
  })

  it('refuses the numbers that mfa.sms.allow refuses', async () => {
    const { fetch, outbox } = await setup({
      mfa: { sms: { allow: (phone) => phone.startsWith('+33') } },
    })
    const { accessToken } = (await login(fetch)).body
    const refused = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'sms', phoneNumber: '+8821234567890' },
      accessToken
    )
    expect(refused.res.status).toBe(403)
    expect(refused.body.error).toBe('PHONE_NUMBER_NOT_ALLOWED')
    expect(outbox.messages).toEqual([])
    const allowed = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'sms', phoneNumber: '+33612345678' },
      accessToken
    )
    expect(allowed.res.status).toBe(200)
  })

  it('limits the codes sent per phone number and per address', async () => {
    const { fetch } = await setup({
      mfa: { sms: true, maxFactors: 10 },
      rateLimits: {
        mfa: { sendCode: false, enrollIp: { max: 4, window: '1h' } },
      },
    })
    const { accessToken } = (await login(fetch)).body
    const enroll = (phoneNumber: string) =>
      post(
        fetch,
        '/auth/mfa/factors',
        { type: 'sms', phoneNumber },
        accessToken
      )
    for (let i = 0; i < 3; i++) {
      expect((await enroll('+33612345678')).res.status).toBe(200)
    }
    expect((await enroll('+33612345678')).body.error).toBe('TOO_MANY_REQUESTS')
    // Four codes sent from the address: the fifth is refused.
    expect((await enroll('+33612345679')).res.status).toBe(200)
    expect((await enroll('+33612345670')).body.error).toBe('TOO_MANY_REQUESTS')
  })
})

describe('trusted devices', () => {
  const trusted = async (settings: Partial<AuthOptions>) => {
    const app = await setup(settings)
    // A session of the app: `required: 'always'` asks a factor at login.
    const { accessToken } = await app.auth.generateTokensForUser({
      userId: ADA.id,
      method: 'password',
    })
    const { secret } = await enrollTotp(app.fetch, accessToken)
    const challenge = (await login(app.fetch)).body
    const verified = await post(app.fetch, '/auth/mfa/verify', {
      challengeToken: challenge.challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
      rememberDevice: true,
    })
    return { ...app, trustedDeviceToken: verified.body.trustedDeviceToken }
  }

  it('do not skip the second factor that beforeSession asks', async () => {
    let force = false
    const { fetch, trustedDeviceToken } = await trusted({
      mfa: { totp: { issuer: 'Notes' }, trustedDevices: true },
      beforeSession: () => (force ? { requireMfa: true } : undefined),
    })
    expect((await login(fetch, { trustedDeviceToken })).body.status).toBe(
      'authenticated'
    )
    force = true
    const risky = await login(fetch, { trustedDeviceToken })
    expect(risky.body.status).toBe('mfa_required')
  })

  it("do not skip required: 'always'", async () => {
    const { fetch, trustedDeviceToken } = await trusted({
      mfa: {
        totp: { issuer: 'Notes' },
        trustedDevices: true,
        required: 'always',
      },
    })
    const again = await login(fetch, { trustedDeviceToken })
    expect(again.body.status).toBe('mfa_required')
  })

  it('set a SameSite=Lax cookie, sent by the OAuth callbacks', async () => {
    const { fetch, secret } = await (async () => {
      const app = await setup({
        mfa: { totp: { issuer: 'Notes' }, trustedDevices: true },
        cookies: { enabled: true },
      })
      const enrolled = await enrollTotp(
        app.fetch,
        (await login(app.fetch)).body.accessToken
      )
      return { ...app, secret: enrolled.secret }
    })()
    const challenge = (await login(fetch)).body
    const verified = await fetch('/auth/mfa/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeToken: challenge.challengeToken,
        method: 'totp',
        code: await generateTotp(secret),
        rememberDevice: true,
        mode: 'cookie',
      }),
    })
    const device = verified.headers
      .getSetCookie()
      .find((cookie) => cookie.includes('dotpress_trusted_device='))
    expect(device).toMatch(/SameSite=Lax/i)
  })
})

describe('the factors of a user', () => {
  it('a factor of a type removed from the settings still counts: refused', async () => {
    const { fetch, dataProvider } = await setup({
      mfa: { totp: { issuer: 'Notes' } },
    })
    const { factorId } = await dataProvider.mfa!.createFactor({
      userId: ADA.id,
      type: 'sms',
      label: null,
      secret: null,
      phoneNumber: '+33612345678',
    })
    await dataProvider.mfa!.verifyFactor(factorId, new Date(), {
      makePrimary: true,
    })
    const { res, body } = await login(fetch)
    expect(res.status).toBe(403)
    expect(body.error).toBe('MFA_ENROLLMENT_REQUIRED')
  })

  it('the recovery codes follow the passkeys too', async () => {
    const { fetch, dataProvider } = await setup({
      mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
      passkeys: passkeys(),
    })
    const { accessToken } = (await login(fetch)).body
    const { registered } = await registerPasskey(fetch, accessToken)
    expect(registered.body.recoveryCodes).toHaveLength(10)
    const { factorId, recoveryCodes } = await enrollTotp(fetch, accessToken)
    expect(recoveryCodes).toBeUndefined()

    await call(
      fetch,
      'DELETE',
      `/auth/mfa/factors/${factorId}`,
      undefined,
      accessToken
    )
    expect(await dataProvider.mfa!.countRecoveryCodes(ADA.id)).toBe(10)
    const regenerated = await post(
      fetch,
      '/auth/mfa/recovery-codes',
      {},
      accessToken
    )
    expect(regenerated.body.recoveryCodes).toHaveLength(10)
  })
})

describe('step-up', () => {
  it('a passkey challenge does not replace the code sent', async () => {
    const { fetch, outbox } = await setup({
      mfa: { email: true },
      passkeys: passkeys(),
    })
    const { accessToken } = (await login(fetch)).body
    await registerPasskey(fetch, accessToken)
    const started = await post(
      fetch,
      '/auth/mfa/factors',
      { type: 'email' },
      accessToken
    )
    await post(
      fetch,
      `/auth/mfa/factors/${started.body.factorId}/confirm`,
      {
        code: outbox.last('mfa_code', ADA.email!)!.code,
        challengeToken: started.body.challengeToken,
      },
      accessToken
    )
    const sent = await post(fetch, '/auth/step-up/send', {}, accessToken)
    const code = outbox.last('mfa_code', ADA.email!)!.code
    await post(fetch, '/auth/step-up/passkey/options', {}, accessToken)
    const stepped = await post(
      fetch,
      '/auth/step-up',
      { method: 'email', code, challengeToken: sent.body.challengeToken },
      accessToken
    )
    expect(stepped.res.status).toBe(200)
  })

  it('refuses the impersonation sessions, like requireRecentAuth()', async () => {
    const { auth, fetch } = await setup({ mfa: { email: true } }, [
      ADA,
      {
        ...ADA,
        id: 'u2',
        username: 'bob@example.com',
        email: 'bob@example.com',
      },
    ])
    const { accessToken } = await auth.sessions.impersonate({
      actorId: 'u2',
      userId: 'u1',
      absoluteTimeout: '15m',
    })
    for (const path of ['/auth/step-up/send', '/auth/step-up']) {
      const { body } = await post(
        fetch,
        path,
        { method: 'password', password: 'x' },
        accessToken
      )
      expect(body.error).toBe('IMPERSONATION_FORBIDDEN')
    }
    const deleted = await call(
      fetch,
      'DELETE',
      '/projects/1',
      undefined,
      accessToken
    )
    expect(deleted.res.status).toBe(403)
    expect(deleted.body.error).toBe('IMPERSONATION_FORBIDDEN')
  })
})

describe('stored secrets', () => {
  it('keeps the codes by email as a keyed hash', async () => {
    const { fetch, dataProvider, outbox } = await setup({
      mfa: { required: 'always', email: true },
    })
    const { challengeToken } = (await login(fetch)).body
    await post(fetch, '/auth/mfa/send', { challengeToken })
    const { code } = outbox.last('mfa_code', ADA.email!)!
    const token = [...dataProvider.tables.tokens.values()].find(
      (item) => item.purpose === 'mfa_challenge'
    )!
    const { hash } = token.payload.code as { hash: string }
    expect(hash).not.toBe(await sha256(`${token.id}:${code}`))
    expect(hash).not.toBe(await sha256(code!))
  })

  it('refuses a passkey response whose user handle is another user', async () => {
    const app = await setup({ passkeys: passkeys() })
    const { authenticator } = await registerPasskey(
      app.fetch,
      (await login(app.fetch)).body.accessToken
    )
    const options = await post(app.fetch, '/auth/passkeys/login/options', {})
    const response = await authenticator.getAssertion(options.body.options)
    response.response.userHandle = toBase64Url(new TextEncoder().encode('u2'))
    const forged = await post(app.fetch, '/auth/passkeys/login', {
      challengeToken: options.body.challengeToken,
      response,
    })
    expect(forged.res.status).toBe(401)
    expect(forged.body.error).toBe('PASSKEY_VERIFICATION_FAILED')
  })
})

describe('R5: an attempts ceiling on the codes of a user', () => {
  it.each(['totp', 'recovery_code'] as const)(
    'checks at most 30 of 40 parallel wrong %s step-up codes',
    async (method) => {
      const { fetch } = await setup({
        mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
      })
      const { accessToken } = (await login(fetch)).body
      await enrollTotp(fetch, accessToken)
      const guesses = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          post(
            fetch,
            '/auth/step-up',
            { method, code: String(100000 + i) },
            accessToken
          )
        )
      )
      const statuses = guesses.map(({ res }) => res.status)
      expect(
        statuses.filter((status) => status === 400).length
      ).toBeLessThanOrEqual(30)
      expect(statuses.filter((status) => status !== 400)).toEqual(
        statuses.filter((status) => status === 429)
      )
    }
  )

  it('checks at most 30 of 40 parallel wrong codes across challenges', async () => {
    // From many addresses: no limit per IP address.
    const { fetch } = await setup({
      mfa: { totp: { issuer: 'Notes' } },
      rateLimits: {
        login: { usernameAndIp: false },
        tokenChecks: { ip: false },
      },
    })
    await enrollTotp(fetch, (await login(fetch)).body.accessToken)
    const challenges: string[] = []
    for (let i = 0; i < 8; i++) {
      challenges.push((await login(fetch)).body.challengeToken)
    }
    const guesses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        post(fetch, '/auth/mfa/verify', {
          challengeToken: challenges[i % 8],
          method: 'totp',
          code: String(100000 + i),
        })
      )
    )
    const errors = guesses.map(({ body }) => body.error)
    expect(
      errors.filter((error) => error === 'INVALID_CODE').length
    ).toBeLessThanOrEqual(30)
    expect(errors.filter((error) => error !== 'INVALID_CODE')).toEqual(
      errors.filter((error) => error === 'TOO_MANY_REQUESTS')
    )
  })
})

describe('round 2: Low findings of the second factors', () => {
  it('limits the codes sent to a phone number after its enrollment', async () => {
    const BOB: MemoryUser = {
      ...ADA,
      id: 'u2',
      username: 'bob@example.com',
      email: 'bob@example.com',
    }
    const PHONE = '+33612345678'
    const { fetch, outbox } = await setup(
      { mfa: { sms: true }, rateLimits: { mfa: { sendCode: false } } },
      [ADA, BOB]
    )
    const enrollSms = async (username: string) => {
      const { accessToken } = (
        await post(fetch, '/auth/login', {
          username,
          password: 'correct horse',
        })
      ).body
      const started = await post(
        fetch,
        '/auth/mfa/factors',
        { type: 'sms', phoneNumber: PHONE },
        accessToken
      )
      const confirmed = await post(
        fetch,
        `/auth/mfa/factors/${started.body.factorId}/confirm`,
        {
          code: outbox.last('mfa_code', PHONE)!.code,
          challengeToken: started.body.challengeToken,
        },
        accessToken
      )
      expect(confirmed.body.status).toBe('enrolled')
      return accessToken as string
    }
    const ada = await enrollSms(ADA.username)
    await enrollSms(BOB.username)
    // Two codes sent to the number: the login challenge sends the third.
    const { challengeToken } = (await login(fetch)).body
    const sent = await post(fetch, '/auth/mfa/send', { challengeToken })
    expect(sent.res.status).toBe(200)
    const count = outbox.messages.filter(({ to }) => to === PHONE).length

    const stepUp = await post(fetch, '/auth/step-up/send', {}, ada)
    expect(stepUp.res.status).toBe(429)
    expect(stepUp.body.error).toBe('TOO_MANY_REQUESTS')
    const again = await post(fetch, '/auth/mfa/send', { challengeToken })
    expect(again.res.status).toBe(429)
    expect(outbox.messages.filter(({ to }) => to === PHONE)).toHaveLength(count)
  })

  it('refuses the rename of a passkey to an impersonation session', async () => {
    const { auth, fetch, dataProvider } = await setup(
      { passkeys: passkeys() },
      [
        ADA,
        {
          ...ADA,
          id: 'u2',
          username: 'bob@example.com',
          email: 'bob@example.com',
        },
      ]
    )
    await registerPasskey(fetch, (await login(fetch)).body.accessToken)
    const [passkey] = await dataProvider.passkeys!.list(ADA.id)
    const { accessToken } = await auth.sessions.impersonate({
      actorId: 'u2',
      userId: ADA.id,
      absoluteTimeout: '15m',
    })
    const renamed = await call(
      fetch,
      'PATCH',
      `/auth/passkeys/${passkey!.id}`,
      { name: 'Renamed' },
      accessToken
    )
    expect(renamed.res.status).toBe(403)
    expect(renamed.body.error).toBe('IMPERSONATION_FORBIDDEN')
    expect((await dataProvider.passkeys!.list(ADA.id))[0]!.name).toBe(
      passkey!.name
    )
  })

  it('a passkey still counts when the settings remove the passkeys', async () => {
    const dataProvider = createMemoryDataProvider({ users: [ADA] })
    const before = await setup({
      dataProvider,
      mfa: { totp: { issuer: 'Notes' } },
      passkeys: passkeys(),
    })
    await registerPasskey(
      before.fetch,
      (await login(before.fetch)).body.accessToken
    )
    expect((await login(before.fetch)).body.status).toBe('mfa_required')

    const after = await setup({
      dataProvider,
      mfa: { totp: { issuer: 'Notes' } },
    })
    const { res, body } = await login(after.fetch)
    expect(res.status).toBe(403)
    expect(body.error).toBe('MFA_ENROLLMENT_REQUIRED')
  })

  it('the recovery codes stay the way in when the settings remove the passkeys', async () => {
    const dataProvider = createMemoryDataProvider({ users: [ADA] })
    const before = await setup({
      dataProvider,
      mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
      passkeys: passkeys(),
    })
    const { registered } = await registerPasskey(
      before.fetch,
      (await login(before.fetch)).body.accessToken
    )
    const after = await setup({
      dataProvider,
      mfa: { totp: { issuer: 'Notes' }, recoveryCodes: true },
    })
    const challenge = (await login(after.fetch)).body
    expect(challenge).toMatchObject({
      status: 'mfa_required',
      passkey: false,
      recoveryCode: true,
    })
    const verified = await post(after.fetch, '/auth/mfa/verify', {
      challengeToken: challenge.challengeToken,
      method: 'recovery_code',
      code: registered.body.recoveryCodes[0],
    })
    expect(verified.body.status).toBe('authenticated')
  })
})
