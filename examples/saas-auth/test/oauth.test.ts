import { createGoogleProvider } from '@dotpress/auth/oauth'
import {
  createFakeOidcProvider,
  type FakeOidcProvider,
} from '@dotpress/auth/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  APP_URL,
  cookieHeader,
  pkcePair,
  startApp,
  type TestApi,
} from './support.ts'

// Sign in with Google: a fake OpenID Connect provider, with the issuer of
// Google, answers the requests of the provider (its fetch).
let api: TestApi
let google: FakeOidcProvider

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
  google = createFakeOidcProvider({
    issuer: 'https://accounts.google.com',
    clientSecret: 'google-secret',
  })
  api = await startApp({
    oauthProviders: [
      createGoogleProvider({
        clientId: 'google-client',
        clientSecret: 'google-secret',
        fetch: google.fetch,
      }),
    ],
  })
})

afterEach(async () => {
  await api.close()
  vi.useRealTimers()
})

const GRACE = {
  subject: 'google-grace',
  email: 'grace@gmail.com',
  name: 'Grace',
}

/** Starts the flow, consents at Google, and follows the callback. */
const signInWithGoogle = async (query = '') => {
  const started = await api.request(
    `/auth/oauth/google/start?redirectTo=${encodeURIComponent(`${APP_URL}/home`)}${query}`,
    { redirect: 'manual' }
  )
  expect(started.status).toBe(302)
  const location = started.headers.get('location')!
  expect(location).toMatch(/^https:\/\/accounts\.google\.com\//)
  const parameters = google.authorize(location, GRACE)
  const callback = await api.request(
    `/auth/oauth/google/callback?${parameters}`,
    { redirect: 'manual', headers: { cookie: cookieHeader(started) } }
  )
  return { callback, redirect: new URL(callback.headers.get('location')!) }
}

it('signs a new user up, links the Google account, and sets the cookies', async () => {
  const { callback, redirect } = await signInWithGoogle()

  expect(redirect.href).toBe(`${APP_URL}/home`)
  const me = await api.request('/auth/me', {
    headers: {
      cookie: cookieHeader(callback),
      'sec-fetch-site': 'same-origin',
    },
  })
  expect(await me.json()).toMatchObject({ email: 'grace@gmail.com' })
  expect(
    api.db.get(
      'SELECT u.email, u.password_hash, i.provider, i.subject FROM identities i JOIN users u ON u.id = i.user_id'
    )
  ).toEqual({
    email: 'grace@gmail.com',
    password_hash: null,
    provider: 'google',
    subject: 'google-grace',
  })

  // The next sign-in finds the identity: no second account.
  await signInWithGoogle()
  expect(api.db.get('SELECT count(*) AS n FROM users')).toEqual({ n: 1 })
})

it('hands a one-time code to an app in body mode, bound to its PKCE verifier', async () => {
  const { verifier, challenge } = pkcePair()
  const { redirect } = await signInWithGoogle(
    `&mode=body&codeChallenge=${challenge}`
  )
  const code = redirect.searchParams.get('code')
  expect(code).toEqual(expect.any(String))

  // Another app, without the verifier, gets nothing.
  const stolen = await api.post('/auth/token', {
    code,
    codeVerifier: pkcePair().verifier,
  })
  expect(stolen.body.error).toBe('INVALID_CODE_VERIFIER')

  const exchanged = await api.post('/auth/token', {
    code,
    codeVerifier: verifier,
  })
  expect(exchanged.body.status).toBe('authenticated')
  const identities = await api.get(
    '/auth/identities',
    exchanged.body.accessToken
  )
  expect(identities.body).toMatchObject({
    identities: [{ provider: 'google', email: 'grace@gmail.com' }],
  })

  // The code works once.
  const again = await api.post('/auth/token', { code, codeVerifier: verifier })
  expect(again.body.error).toBe('INVALID_TOKEN')
})
