import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  bearer,
  PASSWORD,
  pkcePair,
  startApp,
  type TestApi,
} from './support.ts'

// The account features of @dotpress/auth: the emails are kept by the
// memory provider of the mailer, and the tests follow their links.
let api: TestApi

beforeEach(async () => {
  api = await startApp()
})

afterEach(() => api.close())

const NEW_PASSWORD = 'a brand new passphrase'

/** Subject of the last email sent to an address, once sent. */
const lastSubject = (to: string) =>
  vi.waitFor(() => {
    const mail = api.outbox.sent.findLast((sent) =>
      sent.to.some(({ address }) => address === to)
    )
    if (!mail) throw new Error(`No email sent to ${to}.`)
    return mail.subject
  })

describe('sign-up', () => {
  it('verifies the email before the first login', async () => {
    // The browser that signs up keeps the verifier: the link it opens
    // keeps the password.
    const { verifier, challenge } = pkcePair()
    const signUp = await api.post('/auth/sign-up', {
      email: 'Alice@Example.com',
      password: PASSWORD,
      codeChallenge: challenge,
    })
    expect(signUp.status).toBe(202)
    expect(await signUp.json()).toEqual({ status: 'verification_sent' })
    const token = await api.linkToken('alice@example.com', 'verify-email')

    // After a valid password only: the state of an account is never
    // revealed to who does not know its password.
    const blocked = await api.login('alice@example.com')
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({ error: 'EMAIL_NOT_VERIFIED' })

    const verified = await api.post('/auth/email/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(await verified.json()).toEqual({ status: 'verified' })
    expect((await api.login('alice@example.com')).status).toBe(200)

    // A link is used once.
    const again = await api.post('/auth/email/verify', { token })
    expect(again.status).toBe(400)
    expect(await again.json()).toMatchObject({ error: 'INVALID_TOKEN' })
  })

  it('answers the same for an address already used, and tells its owner', async () => {
    await api.createUser('alice@example.com')

    const res = await api.post('/auth/sign-up', {
      email: 'alice@example.com',
      password: NEW_PASSWORD,
    })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ status: 'verification_sent' })
    expect(await lastSubject('alice@example.com')).toBe(
      'You already have an account'
    )
    expect(await api.store.users.list()).toHaveLength(1)
  })

  it('rejects short passwords, and passwords bcrypt would truncate', async () => {
    const short = await api.post('/auth/sign-up', {
      email: 'alice@example.com',
      password: 'short',
    })
    expect(short.status).toBe(400)
    expect(await short.json()).toMatchObject({
      error: 'WEAK_PASSWORD',
      data: { rule: 'min_length' },
    })

    // 37 characters, but 74 bytes in UTF-8: bcrypt reads 72 bytes at most.
    const long = await api.post('/auth/sign-up', {
      email: 'alice@example.com',
      password: 'é'.repeat(37),
    })
    expect(long.status).toBe(400)
    expect(await long.json()).toMatchObject({
      error: 'WEAK_PASSWORD',
      data: { rule: 'max_length' },
    })
  })
})

describe('password reset', () => {
  it('sets a new password from the link, and logs out every device', async () => {
    await api.createUser('alice@example.com')
    const session = await api.loginTokens('alice@example.com')

    // The same answer for an unknown address: no account is revealed.
    for (const email of ['alice@example.com', 'nobody@example.com']) {
      const forgot = await api.post('/auth/password/forgot', { email })
      expect(forgot.status).toBe(202)
      expect(await forgot.json()).toEqual({ status: 'accepted' })
    }
    const token = await api.linkToken('alice@example.com', 'reset-password')

    const reset = await api.post('/auth/password/reset', {
      token,
      password: NEW_PASSWORD,
    })
    expect(await reset.json()).toEqual({ status: 'password_reset' })

    expect((await api.login('alice@example.com')).status).toBe(401)
    expect(
      (await api.login('alice@example.com', {}, NEW_PASSWORD)).status
    ).toBe(200)

    const notes = await api.request('/notes', {
      headers: bearer(session.accessToken),
    })
    expect(notes.status).toBe(401)
    const refreshed = await api.post('/auth/refresh', {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
    })
    expect(refreshed.status).toBe(401)

    const reused = await api.post('/auth/password/reset', {
      token,
      password: 'yet another passphrase',
    })
    expect(await reused.json()).toMatchObject({ error: 'INVALID_TOKEN' })
  })
})

describe('password change', () => {
  const change = (accessToken: string, currentPassword: string) =>
    api.post(
      '/auth/password/change',
      { currentPassword, newPassword: NEW_PASSWORD },
      bearer(accessToken)
    )

  it('requires the current password', async () => {
    await api.createUser('alice@example.com')
    const { accessToken } = await api.loginTokens('alice@example.com')

    const res = await change(accessToken, 'not the password')
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: 'INVALID_PASSWORD' })
  })

  it('logs out every device, and notifies the user', async () => {
    await api.createUser('alice@example.com')
    const phone = await api.loginTokens('alice@example.com')
    const laptop = await api.loginTokens('alice@example.com')

    const changed = await change(laptop.accessToken, PASSWORD)
    expect(await changed.json()).toEqual({ status: 'password_changed' })

    // Without a sessions store, the sessions cannot be singled out: the
    // current one ends too.
    for (const device of [phone, laptop]) {
      const notes = await api.request('/notes', {
        headers: bearer(device.accessToken),
      })
      expect(notes.status).toBe(401)
    }

    expect((await api.login('alice@example.com')).status).toBe(401)
    expect(
      (await api.login('alice@example.com', {}, NEW_PASSWORD)).status
    ).toBe(200)
    expect(await lastSubject('alice@example.com')).toBe(
      'Your password was changed'
    )
  })
})

describe('email change', () => {
  const request = async (newEmail: string) => {
    const { accessToken } = await api.loginTokens('alice@example.com')
    const res = await api.post(
      '/auth/email/change',
      { newEmail, currentPassword: PASSWORD },
      bearer(accessToken)
    )
    expect(res.status).toBe(202)
    return accessToken
  }

  it('changes the address once the new one is confirmed', async () => {
    await api.createUser('alice@example.com')
    const accessToken = await request('alice@work.example')
    const token = await api.linkToken(
      'alice@work.example',
      'confirm-email-change'
    )

    // In a session of the user who asked the change.
    const confirmed = await api.post(
      '/auth/email/change/confirm',
      { token },
      bearer(accessToken)
    )
    expect(await confirmed.json()).toEqual({ status: 'email_changed' })

    expect((await api.login('alice@example.com')).status).toBe(401)
    expect((await api.login('alice@work.example')).status).toBe(200)
    // Every session ends, and the old address is told.
    const notes = await api.request('/notes', {
      headers: bearer(accessToken),
    })
    expect(notes.status).toBe(401)
    expect(await lastSubject('alice@example.com')).toBe(
      'Your email address was changed'
    )
  })

  it('refuses an address another account took meanwhile', async () => {
    await api.createUser('alice@example.com')
    const accessToken = await request('alice@work.example')
    const token = await api.linkToken(
      'alice@work.example',
      'confirm-email-change'
    )
    await api.createUser('alice@work.example')

    const confirmed = await api.post(
      '/auth/email/change/confirm',
      { token },
      bearer(accessToken)
    )
    expect(confirmed.status).toBe(409)
    expect(await confirmed.json()).toMatchObject({ error: 'EMAIL_TAKEN' })
  })
})
