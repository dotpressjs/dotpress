import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  cookieHeader,
  messageTo,
  PASSWORD,
  pkcePair,
  startApp,
  type TestApi,
} from './support.ts'

// Accounts with a password: sign-up, email verification, login in both
// modes, password reset and change.
let api: TestApi

beforeEach(async () => {
  api = await startApp()
})

afterEach(() => api.close())

describe('sign-up', () => {
  it('verifies the address, then logs in', async () => {
    // The browser that signs up keeps the verifier: the link it opens
    // keeps the password.
    const { verifier, challenge } = pkcePair()
    const signUp = await api.post('/auth/sign-up', {
      email: 'Alice@Example.com',
      password: PASSWORD,
      name: 'Alice',
      codeChallenge: challenge,
    })
    expect(signUp.res.status).toBe(202)
    expect(signUp.body).toEqual({ status: 'verification_sent' })

    // No session before the verification.
    const early = await api.login('alice@example.com')
    expect(early.res.status).toBe(403)
    expect(early.body.error).toBe('EMAIL_NOT_VERIFIED')

    const { token } = await messageTo(
      api.outbox,
      'email_verification',
      'alice@example.com'
    )
    const verified = await api.post('/auth/email/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(verified.res.status).toBe(200)
    expect(verified.body).toEqual({ status: 'verified' })

    const login = await api.login('alice@example.com')
    expect(login.res.status).toBe(200)
    expect(login.body.status).toBe('authenticated')
    const me = await api.get('/auth/me', login.body.accessToken)
    expect(me.body).toEqual({
      id: login.body.userId,
      email: 'alice@example.com',
      roles: ['user'],
    })

    // The extra field of the sign-up, and the audit log of the steps.
    expect(
      api.db.get(
        'SELECT name, status FROM users WHERE id = ?',
        login.body.userId
      )
    ).toEqual({ name: 'Alice', status: 'active' })
    const types = api.db
      .all<{ type: string }>('SELECT type FROM audit_events ORDER BY id')
      .map((event) => event.type)
    expect(types).toEqual(
      expect.arrayContaining([
        'user.signed_up',
        'user.email_verified',
        'session.created',
        'login.succeeded',
      ])
    )
  })

  it('refuses a short password', async () => {
    const { res, body } = await api.post('/auth/sign-up', {
      email: 'alice@example.com',
      password: 'too short',
    })
    expect(res.status).toBe(400)
    expect(body.error).toBe('WEAK_PASSWORD')
  })
})

describe('login', () => {
  it('sets httpOnly cookies in cookie mode', async () => {
    await api.createUser('alice@example.com')

    const login = await api.login('alice@example.com', { mode: 'cookie' })
    expect(login.res.status).toBe(200)
    expect(login.body.accessToken).toBeUndefined()

    const me = await api.request('/auth/me', {
      headers: {
        cookie: cookieHeader(login.res),
        'sec-fetch-site': 'same-origin',
      },
    })
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ email: 'alice@example.com' })
  })

  it('limits the failed attempts, with the SQL store', async () => {
    await api.createUser('alice@example.com')
    const attempt = () =>
      api.post('/auth/login', {
        username: 'alice@example.com',
        password: 'not the password',
      })

    for (let index = 0; index < 5; index++) {
      expect((await attempt()).res.status).toBe(401)
    }
    expect((await attempt()).res.status).toBe(429)
    expect(
      api.db.get<{ n: number }>('SELECT count(*) AS n FROM rate_limits')?.n
    ).toBeGreaterThan(0)
  })
})

describe('passwords', () => {
  it('resets a forgotten password with the link of its email', async () => {
    await api.createUser('alice@example.com')
    const accessToken = await api.accessTokenOf('alice@example.com')

    const forgot = await api.post('/auth/password/forgot', {
      email: 'alice@example.com',
    })
    expect(forgot.res.status).toBe(202)
    const { token } = await messageTo(
      api.outbox,
      'password_reset',
      'alice@example.com'
    )
    const reset = await api.post('/auth/password/reset', {
      token,
      password: 'a brand new passphrase',
    })
    expect(reset.res.status).toBe(200)

    // Every session ends at once (isSessionRevoked), the new password works.
    expect((await api.get('/auth/me', accessToken)).res.status).toBe(401)
    const login = await api.post('/auth/login', {
      username: 'alice@example.com',
      password: 'a brand new passphrase',
    })
    expect(login.body.status).toBe('authenticated')
  })

  it('changes the password with the current one', async () => {
    await api.createUser('alice@example.com')
    const accessToken = await api.accessTokenOf('alice@example.com')

    const changed = await api.post(
      '/auth/password/change',
      { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' },
      accessToken
    )
    expect(changed.res.status).toBe(200)
    expect((await api.login('alice@example.com')).res.status).toBe(401)
  })
})
