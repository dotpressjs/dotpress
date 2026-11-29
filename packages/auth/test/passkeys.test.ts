import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  type AuthEvent,
  type AuthOptions,
} from '../src/index.js'
import { createPasskeys, type PasskeysOptions } from '../src/passkeys/index.js'
import {
  createMemoryDataProvider,
  createVirtualAuthenticator,
  type MemoryDataProvider,
  type MemoryUser,
  type VirtualAssertionInput,
  type VirtualAuthenticator,
  type VirtualCreationOptions,
  type VirtualRequestOptions,
} from '../src/testing/index.js'
import { keys, plainHasher } from './support.js'

const RP_ID = 'example.com'
const ORIGIN = 'https://app.example.com'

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

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

const setup = async (
  settings: Partial<AuthOptions> = {},
  passkeys: Partial<PasskeysOptions> = {},
  users: MemoryUser[] = [ADA]
) => {
  const dataProvider: MemoryDataProvider = createMemoryDataProvider({ users })
  const events: AuthEvent[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    passkeys: createPasskeys({
      rpName: 'Notes',
      rpId: RP_ID,
      origins: [ORIGIN],
      ...passkeys,
    }),
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  return { auth, fetch: fetch as Fetch, dataProvider, events }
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

const passwordLogin = async (fetch: Fetch) =>
  post(fetch, '/auth/login', {
    username: 'ada@example.com',
    password: 'correct horse',
  })

/** Registers a passkey of Ada with a new authenticator. */
const register = async (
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
  expect(options.res.status).toBe(200)
  const response = await authenticator.createCredential(
    options.body.options as VirtualCreationOptions
  )
  const registered = await post(
    fetch,
    '/auth/passkeys/registration',
    {
      challengeToken: options.body.challengeToken,
      response,
      name: 'Laptop',
    },
    accessToken
  )
  return { authenticator, registered }
}

/** A passwordless login with an authenticator. */
const passkeyLogin = async (
  fetch: Fetch,
  authenticator: VirtualAuthenticator,
  input: VirtualAssertionInput = {}
) => {
  const options = await post(fetch, '/auth/passkeys/login/options', {})
  expect(options.res.status).toBe(200)
  const response = await authenticator.getAssertion(
    options.body.options as VirtualRequestOptions,
    input
  )
  return post(fetch, '/auth/passkeys/login', {
    challengeToken: options.body.challengeToken,
    response,
  })
}

describe('createPasskeys()', () => {
  it('rejects invalid options', () => {
    const base = { rpName: 'Notes', rpId: RP_ID, origins: [ORIGIN] }
    expect(() =>
      createPasskeys({ ...base, rpId: 'https://example.com' })
    ).toThrow('createPasskeys(): rpId must be a domain')
    expect(() => createPasskeys({ ...base, origins: [] })).toThrow(
      'createPasskeys(): origins must be a non-empty list of origins.'
    )
    expect(() =>
      createPasskeys({ ...base, origins: ['https://app.example.com/login'] })
    ).toThrow('createPasskeys(): origins must be origins')
    expect(() => createPasskeys({ ...base, maxPerUser: 0 })).toThrow(
      'createPasskeys(): maxPerUser must be a positive integer.'
    )
    expect(() =>
      createPasskeys({ ...base, extra: true } as PasskeysOptions)
    ).toThrow('createPasskeys(): unknown option "extra".')
  })

  it('is required as passkeys of createAuth()', () => {
    expect(() =>
      createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: createMemoryDataProvider(),
        passkeys: { options: {} } as never,
      })
    ).toThrow('createAuth(): passkeys must be created by createPasskeys()')
  })
})

describe('passkey registration and passwordless login', () => {
  it('registers a passkey, then logs in without password: hwk, user, mfa', async () => {
    const { fetch, events } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator, registered } = await register(fetch, accessToken)
    expect(registered.res.status).toBe(200)
    expect(registered.body.recoveryCodes).toBeUndefined()
    expect(events.map((event) => event.type)).toContain('passkey.registered')

    const login = await passkeyLogin(fetch, authenticator)
    expect(login.res.status).toBe(200)
    expect(login.body.status).toBe('authenticated')
    expect(login.body.userId).toBe('u1')
    expect(decodeJwt(login.body.accessToken).amr).toEqual([
      'hwk',
      'user',
      'mfa',
    ])
    expect(events.at(-1)).toMatchObject({ type: 'login.succeeded' })
  })

  it('marks a synced passkey swk', async () => {
    const { fetch } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(
      fetch,
      accessToken,
      createVirtualAuthenticator({
        rpId: RP_ID,
        origin: ORIGIN,
        backedUp: true,
      })
    )
    const login = await passkeyLogin(fetch, authenticator)
    expect(decodeJwt(login.body.accessToken).amr).toContain('swk')
  })

  it('refuses another origin, another RP ID, and no user verification', async () => {
    const { fetch } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(fetch, accessToken)

    for (const input of [
      { origin: 'https://evil.example.org' },
      { rpId: 'evil.example.org' },
      { userVerification: false },
    ]) {
      const login = await passkeyLogin(fetch, authenticator, input)
      expect(login.res.status).toBe(401)
      expect(login.body.error).toBe('PASSKEY_VERIFICATION_FAILED')
    }
  })

  it('accepts a challenge once', async () => {
    const { fetch } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(fetch, accessToken)
    const options = await post(fetch, '/auth/passkeys/login/options', {})
    const response = await authenticator.getAssertion(options.body.options)
    const body = { challengeToken: options.body.challengeToken, response }
    expect((await post(fetch, '/auth/passkeys/login', body)).res.status).toBe(
      200
    )
    const replay = await post(fetch, '/auth/passkeys/login', body)
    expect(replay.res.status).toBe(401)
    expect(replay.body.error).toBe('PASSKEY_VERIFICATION_FAILED')
  })

  it('refuses a counter regression: a cloned authenticator', async () => {
    const { fetch, events } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(fetch, accessToken)
    expect((await passkeyLogin(fetch, authenticator)).res.status).toBe(200)
    expect((await passkeyLogin(fetch, authenticator)).res.status).toBe(200)

    const [credential] = authenticator.credentials
    authenticator.setCounter(credential!.id, 0)
    const login = await passkeyLogin(fetch, authenticator)
    expect(login.res.status).toBe(401)
    expect(login.body.error).toBe('PASSKEY_COUNTER_INVALID')
    expect(events.at(-1)).toMatchObject({
      type: 'passkey.counter_invalid',
      userId: 'u1',
    })
  })

  it('limits the passkeys of a user', async () => {
    const { fetch } = await setup({}, { maxPerUser: 1 })
    const { accessToken } = (await passwordLogin(fetch)).body
    expect((await register(fetch, accessToken)).registered.res.status).toBe(200)
    const options = await post(
      fetch,
      '/auth/passkeys/registration/options',
      {},
      accessToken
    )
    expect(options.res.status).toBe(409)
    expect(options.body.error).toBe('PASSKEY_LIMIT_REACHED')
  })

  it('refuses a registration whose challenge belongs to another user', async () => {
    const { fetch } = await setup({}, {}, [
      ADA,
      {
        ...ADA,
        id: 'u2',
        username: 'bob@example.com',
        email: 'bob@example.com',
      },
    ])
    const ada = (await passwordLogin(fetch)).body.accessToken
    const bob = (
      await post(fetch, '/auth/login', {
        username: 'bob@example.com',
        password: 'correct horse',
      })
    ).body.accessToken
    const options = await post(
      fetch,
      '/auth/passkeys/registration/options',
      {},
      ada
    )
    const response = await createVirtualAuthenticator({
      rpId: RP_ID,
      origin: ORIGIN,
    }).createCredential(options.body.options)
    const registered = await post(
      fetch,
      '/auth/passkeys/registration',
      { challengeToken: options.body.challengeToken, response },
      bob
    )
    expect(registered.res.status).toBe(401)
    expect(registered.body.error).toBe('PASSKEY_VERIFICATION_FAILED')
  })

  it('does not register the login routes without passwordless', async () => {
    const { fetch } = await setup({}, { passwordless: false })
    const options = await post(fetch, '/auth/passkeys/login/options', {})
    expect(options.res.status).toBe(404)
  })
})

describe('passkey management', () => {
  it('lists, renames and removes the passkeys', async () => {
    const { fetch, events } = await setup()
    const { accessToken } = (await passwordLogin(fetch)).body
    const { registered } = await register(fetch, accessToken)
    const { passkeyId } = registered.body

    const listed = await call(
      fetch,
      'GET',
      '/auth/passkeys',
      undefined,
      accessToken
    )
    expect(listed.body.passkeys).toEqual([
      expect.objectContaining({
        id: passkeyId,
        name: 'Laptop',
        deviceType: 'singleDevice',
        backedUp: false,
        lastUsedAt: null,
      }),
    ])
    expect(listed.body.passkeys[0]).not.toHaveProperty('publicKey')

    const renamed = await call(
      fetch,
      'PATCH',
      `/auth/passkeys/${passkeyId}`,
      { name: 'Phone' },
      accessToken
    )
    expect(renamed.body).toEqual({ status: 'renamed' })

    const removed = await call(
      fetch,
      'DELETE',
      `/auth/passkeys/${passkeyId}`,
      undefined,
      accessToken
    )
    expect(removed.body).toEqual({ status: 'removed' })
    expect(events.at(-1)).toMatchObject({ type: 'passkey.removed', passkeyId })

    const unknown = await call(
      fetch,
      'DELETE',
      `/auth/passkeys/${passkeyId}`,
      undefined,
      accessToken
    )
    expect(unknown.res.status).toBe(404)
    expect(unknown.body.error).toBe('PASSKEY_NOT_FOUND')
  })

  it('keeps the last passkey of an account without password', async () => {
    const { fetch, auth } = await setup({}, {}, [
      { ...ADA, passwordHash: undefined },
    ])
    const { accessToken } = await auth.generateTokensForUser({
      userId: 'u1',
      method: 'magic_link',
    })
    const { registered } = await register(fetch, accessToken)
    const removed = await call(
      fetch,
      'DELETE',
      `/auth/passkeys/${registered.body.passkeyId}`,
      undefined,
      accessToken
    )
    expect(removed.res.status).toBe(409)
    expect(removed.body.error).toBe('LAST_LOGIN_METHOD')
  })
})

describe('passkey as second factor', () => {
  const mfaSettings: Partial<AuthOptions> = {
    secrets: { keys: [SECRET_KEY] },
    mfa: { recoveryCodes: true },
  }

  it('gives the recovery codes with the first passkey', async () => {
    const { fetch } = await setup(mfaSettings)
    const { accessToken } = (await passwordLogin(fetch)).body
    const { registered } = await register(fetch, accessToken)
    expect(registered.body.recoveryCodes).toHaveLength(10)
  })

  it('completes a password login with a passkey', async () => {
    const { fetch } = await setup(mfaSettings)
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(fetch, accessToken)

    const first = await passwordLogin(fetch)
    expect(first.body).toMatchObject({
      status: 'mfa_required',
      passkey: true,
      recoveryCode: true,
    })
    const { challengeToken } = first.body
    const options = await post(fetch, '/auth/mfa/passkey/options', {
      challengeToken,
    })
    expect(options.res.status).toBe(200)

    const wrong = await authenticator.getAssertion(options.body.options, {
      origin: 'https://evil.example.org',
    })
    const failed = await post(fetch, '/auth/mfa/verify', {
      challengeToken,
      method: 'passkey',
      response: wrong,
    })
    expect(failed.res.status).toBe(400)
    expect(failed.body.error).toBe('INVALID_CODE')

    const response = await authenticator.getAssertion(options.body.options)
    const verified = await post(fetch, '/auth/mfa/verify', {
      challengeToken,
      method: 'passkey',
      response,
    })
    expect(verified.res.status).toBe(200)
    expect(verified.body.status).toBe('authenticated')
    expect(decodeJwt(verified.body.accessToken).amr).toEqual(
      expect.arrayContaining(['pwd', 'hwk', 'mfa'])
    )
  })

  it('authenticates a session again with a passkey', async () => {
    const { fetch } = await setup(mfaSettings)
    const { accessToken } = (await passwordLogin(fetch)).body
    const { authenticator } = await register(fetch, accessToken)

    const options = await post(
      fetch,
      '/auth/step-up/passkey/options',
      {},
      accessToken
    )
    expect(options.res.status).toBe(200)
    const response = await authenticator.getAssertion(options.body.options)
    const stepUp = await post(
      fetch,
      '/auth/step-up',
      {
        method: 'passkey',
        response,
        challengeToken: options.body.challengeToken,
      },
      accessToken
    )
    expect(stepUp.res.status).toBe(200)
    expect(stepUp.body.mfaVerifiedAt).toBeDefined()
    expect(decodeJwt(stepUp.body.accessToken).amr).toEqual(
      expect.arrayContaining(['hwk', 'mfa'])
    )
  })

  it('needs a factor or passkeys', () => {
    expect(() =>
      createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: createMemoryDataProvider(),
        mfa: {},
      })
    ).toThrow(
      'createAuth(): mfa needs at least one factor: mfa.totp, mfa.email, mfa.sms or passkeys.'
    )
  })
})
