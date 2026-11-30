import { generateTotp } from '@dotpress/auth/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { messageTo, PASSWORD, startApp, type TestApi } from './support.ts'

// Second factors: TOTP enrollment, the challenge of the login, recovery
// codes, trusted devices, email codes, and the routes that ask a second
// factor (requireMfa) or a recent login (requireRecentAuth).
let api: TestApi

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
  api = await startApp()
  await api.createUser('ada@acme.com')
})

afterEach(async () => {
  await api.close()
  vi.useRealTimers()
})

/** Moves the clock forward: a TOTP code is accepted once per period. */
const later = (seconds: number) =>
  vi.setSystemTime(new Date(Date.now() + seconds * 1000))

/** Enrolls an authenticator app, from a session without second factor. */
const enrollTotp = async (accessToken: string) => {
  const started = await api.post(
    '/auth/mfa/factors',
    { type: 'totp', label: 'Phone' },
    accessToken
  )
  expect(started.res.status).toBe(200)
  expect(started.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//)
  const confirmed = await api.post(
    `/auth/mfa/factors/${started.body.factorId}/confirm`,
    { code: await generateTotp(started.body.secret) },
    accessToken
  )
  expect(confirmed.res.status).toBe(200)
  later(30)
  return {
    secret: started.body.secret,
    recoveryCodes: confirmed.body.recoveryCodes,
  }
}

describe('TOTP', () => {
  it('asks the code of the authenticator app at login', async () => {
    const { secret } = await enrollTotp(await api.accessTokenOf('ada@acme.com'))

    const login = await api.login('ada@acme.com')
    expect(login.body).toMatchObject({
      status: 'mfa_required',
      factors: [{ type: 'totp', primary: true }],
      recoveryCode: true,
    })
    expect(login.body.accessToken).toBeUndefined()

    const verified = await api.post('/auth/mfa/verify', {
      challengeToken: login.body.challengeToken,
      method: 'totp',
      code: await generateTotp(secret),
      rememberDevice: true,
    })
    expect(verified.body.status).toBe('authenticated')
    const me = await api.get('/auth/me', verified.body.accessToken)
    expect(me.body.email).toBe('ada@acme.com')

    // The device is trusted: the next login skips the second factor.
    const trusted = await api.login('ada@acme.com', {
      trustedDeviceToken: verified.body.trustedDeviceToken,
    })
    expect(trusted.body.status).toBe('authenticated')
    const factors = await api.get('/auth/mfa/factors', trusted.body.accessToken)
    expect(factors.body).toMatchObject([{ type: 'totp', verified: true }])
  })

  it('closes a challenge after 5 wrong codes', async () => {
    const { secret } = await enrollTotp(await api.accessTokenOf('ada@acme.com'))
    const { challengeToken } = (await api.login('ada@acme.com')).body
    const verify = (code: string) =>
      api.post('/auth/mfa/verify', { challengeToken, method: 'totp', code })

    // The failed attempts are counted outside the rolled back steps.
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await verify('000000')).body.error).toBe('INVALID_CODE')
    }
    const closed = await verify(await generateTotp(secret))
    expect(closed.res.status).toBe(401)
    expect(closed.body.error).toBe('INVALID_MFA_CHALLENGE')
  })

  it('accepts each recovery code once', async () => {
    const { recoveryCodes } = await enrollTotp(
      await api.accessTokenOf('ada@acme.com')
    )
    expect(recoveryCodes).toHaveLength(10)
    const [code] = recoveryCodes

    const verify = async () =>
      api.post('/auth/mfa/verify', {
        challengeToken: (await api.login('ada@acme.com')).body.challengeToken,
        method: 'recovery_code',
        code,
      })
    expect((await verify()).body.status).toBe('authenticated')
    expect((await verify()).body.error).toBe('INVALID_CODE')
    expect(
      api.db.get(
        "SELECT data FROM audit_events WHERE type = 'mfa.recovery_code_used'"
      )
    ).toEqual({ data: expect.stringContaining('"remaining":9') })
  })
})

describe('email codes', () => {
  it('sends a code to the address of the account', async () => {
    const accessToken = await api.accessTokenOf('ada@acme.com')
    const started = await api.post(
      '/auth/mfa/factors',
      { type: 'email' },
      accessToken
    )
    const enrollment = await messageTo(api.outbox, 'mfa_code', 'ada@acme.com')
    await api.post(
      `/auth/mfa/factors/${started.body.factorId}/confirm`,
      { code: enrollment.code, challengeToken: started.body.challengeToken },
      accessToken
    )

    const login = await api.login('ada@acme.com')
    const sent = await api.post('/auth/mfa/send', {
      challengeToken: login.body.challengeToken,
    })
    expect(sent.res.status).toBe(200)
    const message = await messageTo(api.outbox, 'mfa_code', 'ada@acme.com')
    expect(message.purpose).toBe('login')

    const verified = await api.post('/auth/mfa/verify', {
      challengeToken: login.body.challengeToken,
      method: 'email',
      code: message.code,
    })
    expect(verified.body.status).toBe('authenticated')
  })
})

describe('sensitive routes', () => {
  it('asks a second factor to change the SSO of an organization', async () => {
    const owner = await api.tenants.findUserByEmail('ada@acme.com')
    await api.createOrganization({
      id: 'acme',
      domain: 'acme.com',
      ownerId: owner!.id,
    })
    const accessToken = await api.accessTokenOf('ada@acme.com')
    const configure = (token: string) =>
      api.call(
        'PUT',
        '/orgs/acme/sso',
        {
          connection: {
            protocol: 'oidc',
            issuer: 'https://idp.acme.com',
            clientId: 'client',
            clientSecret: 'secret',
          },
          jit: true,
        },
        token
      )

    const refused = await configure(accessToken)
    expect(refused.res.status).toBe(403)
    expect(refused.body.error).toBe('MFA_REQUIRED')

    // A step-up records the second factor in the session: new tokens.
    const { secret } = await enrollTotp(accessToken)
    const stepUp = await api.post(
      '/auth/step-up',
      { method: 'totp', code: await generateTotp(secret) },
      accessToken
    )
    expect(stepUp.res.status).toBe(200)

    const configured = await configure(stepUp.body.accessToken)
    expect(configured.res.status).toBe(200)
    expect(configured.body.sso).toEqual({
      protocol: 'oidc',
      enabled: true,
      enforced: false,
      jit: true,
      tested: false,
    })

    // 10 minutes later, the second factor is too old.
    later(11 * 60)
    expect((await configure(stepUp.body.accessToken)).body.error).toBe(
      'MFA_REQUIRED'
    )
  })

  it('asks a recent login to delete a project', async () => {
    const owner = await api.tenants.findUserByEmail('ada@acme.com')
    await api.createOrganization({ id: 'acme', ownerId: owner!.id })
    const accessToken = await api.accessTokenOf('ada@acme.com')
    const project = await api.post(
      '/orgs/acme/projects',
      { name: 'Roadmap' },
      accessToken
    )
    const remove = (token: string) =>
      api.call(
        'DELETE',
        `/orgs/acme/projects/${project.body.id}`,
        undefined,
        token
      )

    later(11 * 60)
    const stale = await remove(accessToken)
    expect(stale.res.status).toBe(403)
    expect(stale.body.error).toBe('REAUTHENTICATION_REQUIRED')

    const stepUp = await api.post(
      '/auth/step-up',
      { method: 'password', password: PASSWORD },
      accessToken
    )
    const removed = await remove(stepUp.body.accessToken)
    expect(removed.body).toEqual({ status: 'deleted' })
  })
})
