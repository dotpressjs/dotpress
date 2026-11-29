import { createVirtualAuthenticator } from '@dotpress/auth/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { APP_URL, RP_ID, startApp, type TestApi } from './support.ts'

// Passkeys (WebAuthn): the virtual authenticator of @dotpress/auth/testing
// plays the browser and the authenticator.
let api: TestApi

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
  api = await startApp()
})

afterEach(async () => {
  await api.close()
  vi.useRealTimers()
})

it('registers a passkey, then logs in with it, without password', async () => {
  await api.createUser('ada@acme.com')
  const accessToken = await api.accessTokenOf('ada@acme.com')
  const authenticator = createVirtualAuthenticator({
    rpId: RP_ID,
    origin: APP_URL,
  })

  const creation = await api.post(
    '/auth/passkeys/registration/options',
    {},
    accessToken
  )
  const registered = await api.post(
    '/auth/passkeys/registration',
    {
      challengeToken: creation.body.challengeToken,
      response: await authenticator.createCredential(creation.body.options),
      name: 'Laptop',
    },
    accessToken
  )
  expect(registered.res.status).toBe(200)
  const list = await api.get('/auth/passkeys', accessToken)
  expect(list.body).toMatchObject({ passkeys: [{ name: 'Laptop' }] })

  const request = await api.post('/auth/passkeys/login/options')
  const login = await api.post('/auth/passkeys/login', {
    challengeToken: request.body.challengeToken,
    response: await authenticator.getAssertion(request.body.options),
  })
  expect(login.res.status).toBe(200)
  expect(login.body.status).toBe('authenticated')
  const me = await api.get('/auth/me', login.body.accessToken)
  expect(me.body.email).toBe('ada@acme.com')

  // The counter of the authenticator is stored at each use.
  expect(
    api.db.get('SELECT counter, last_used_at FROM passkeys')
  ).toMatchObject({ counter: 1, last_used_at: '2030-01-01T10:00:00.000Z' })
})

it('refuses a copied passkey, whose counter goes back', async () => {
  await api.createUser('ada@acme.com')
  const accessToken = await api.accessTokenOf('ada@acme.com')
  const authenticator = createVirtualAuthenticator({
    rpId: RP_ID,
    origin: APP_URL,
  })
  const creation = await api.post(
    '/auth/passkeys/registration/options',
    {},
    accessToken
  )
  await api.post(
    '/auth/passkeys/registration',
    {
      challengeToken: creation.body.challengeToken,
      response: await authenticator.createCredential(creation.body.options),
    },
    accessToken
  )
  const login = async () => {
    const request = await api.post('/auth/passkeys/login/options')
    return api.post('/auth/passkeys/login', {
      challengeToken: request.body.challengeToken,
      response: await authenticator.getAssertion(request.body.options),
    })
  }
  await login()
  await login()

  const [credential] = authenticator.credentials
  authenticator.setCounter(credential!.id, 1)
  const copied = await login()
  expect(copied.res.status).toBe(401)
  expect(copied.body.error).toBe('PASSKEY_COUNTER_INVALID')
})
