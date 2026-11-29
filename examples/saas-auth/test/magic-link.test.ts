import { afterEach, beforeEach, expect, it } from 'vitest'
import { messageTo, pkcePair, startApp, type TestApi } from './support.ts'

// A login link sent by email, bound with PKCE to the device that asked for
// it: the link alone, opened elsewhere or intercepted, logs nobody in.
let api: TestApi

beforeEach(async () => {
  api = await startApp()
})

afterEach(() => api.close())

it('logs in once with the link, from the device that asked for it', async () => {
  await api.createUser('ada@acme.com', { password: false })
  const { verifier, challenge } = pkcePair()

  const requested = await api.post('/auth/magic-link', {
    email: 'ada@acme.com',
    codeChallenge: challenge,
  })
  expect(requested.res.status).toBe(202)
  const { token, url } = await messageTo(
    api.outbox,
    'magic_link',
    'ada@acme.com'
  )
  expect(url).toBe(`https://app.example.com/magic-link?token=${token}`)

  // Without the verifier of the device: refused, and still usable.
  const elsewhere = await api.post('/auth/magic-link/verify', { token })
  expect(elsewhere.res.status).toBe(400)
  expect(elsewhere.body.error).toBe('INVALID_CODE_VERIFIER')

  const verified = await api.post('/auth/magic-link/verify', {
    token,
    codeVerifier: verifier,
  })
  expect(verified.body.status).toBe('authenticated')
  const me = await api.get('/auth/me', verified.body.accessToken)
  expect(me.body.email).toBe('ada@acme.com')

  const again = await api.post('/auth/magic-link/verify', {
    token,
    codeVerifier: verifier,
  })
  expect(again.body.error).toBe('INVALID_TOKEN')
})

it('answers the same for an unknown address, and sends nothing', async () => {
  const requested = await api.post('/auth/magic-link', {
    email: 'nobody@acme.com',
  })

  expect(requested.res.status).toBe(202)
  expect(requested.body).toEqual({ status: 'accepted' })
  expect(api.outbox.messages).toEqual([])
})
