import { createTestApp } from '@dotpress/testing'
import { describe, expect, it } from 'vitest'
import { describeDataProvider } from '../src/conformance/index.js'
import { authPlugin, createAuth, hashPassword } from '../src/index.js'
import {
  createMemoryDataProvider,
  createMessageOutbox,
} from '../src/testing/index.js'
import type { MemoryDataProvider, MemoryUser } from '../src/testing/index.js'
import { keys, plainHasher, postJson } from './support.js'

describeDataProvider({
  name: 'createMemoryDataProvider() conformance',
  create: () => createMemoryDataProvider(),
})

let memory: MemoryDataProvider
describeDataProvider({
  name: 'createMemoryDataProvider() conformance, every feature',
  create: () => (memory = createMemoryDataProvider()),
  features: {
    sessions: true,
    users: true,
    tokens: true,
    mfa: true,
    trustedDevices: true,
    passkeys: true,
    identities: true,
    transaction: true,
    recordEvent: true,
    isSessionRevoked: true,
    updatePasswordHash: true,
  },
  seedUser: async ({ email, status }) => {
    const created = await memory.users.create(
      {
        email,
        passwordHash: null,
        emailVerified: true,
        method: 'password',
        extra: {},
      },
      { ipAddress: '', userAgent: '', requestId: 'seed', clientId: undefined }
    )
    if (status) memory.tables.users.get(created.userId)!.status = status
    return created
  },
})

describe('describeDataProvider()', () => {
  const create = () => createMemoryDataProvider()

  it('rejects an unknown feature', () => {
    expect(() =>
      describeDataProvider({ create, features: { session: true } as never })
    ).toThrow(
      new TypeError('describeDataProvider(): unknown feature "session".')
    )
  })

  it('rejects a feature that is not a boolean', () => {
    expect(() =>
      describeDataProvider({ create, features: { mfa: 'yes' } as never })
    ).toThrow(
      new TypeError('describeDataProvider(): features.mfa must be a boolean.')
    )
  })

  it('rejects features that are not an object', () => {
    expect(() =>
      describeDataProvider({ create, features: true as never })
    ).toThrow(
      new TypeError(
        'describeDataProvider(): features must be an object of booleans.'
      )
    )
  })

  it('rejects a seedUser that is not a function', () => {
    expect(() =>
      describeDataProvider({ create, seedUser: 'ada' as never })
    ).toThrow(
      new TypeError('describeDataProvider(): seedUser must be a function.')
    )
  })

  it('rejects unknown options', () => {
    expect(() =>
      describeDataProvider({ create, feature: {} } as never)
    ).toThrow(
      new TypeError('describeDataProvider(): unknown option "feature".')
    )
  })
})

describe('createMemoryDataProvider()', () => {
  it('serves the login, refresh and logout routes', async () => {
    const dataProvider = createMemoryDataProvider({
      users: [
        {
          id: 'u1',
          username: 'ada',
          passwordHash: await hashPassword('secret', { hasher: plainHasher }),
          email: 'ada@example.com',
        },
      ],
    })
    const auth = createAuth({
      keys,
      issuer: 'https://api.example.com',
      dataProvider,
      password: { hasher: plainHasher },
    })
    const { fetch } = await createTestApp({
      routers: [],
      plugins: [authPlugin(auth)],
    })

    const login = await fetch(
      '/auth/login',
      postJson({ username: 'ada', password: 'secret' })
    )
    expect(login.status).toBe(200)
    const tokens = await login.json()
    const refreshed = await fetch('/auth/refresh', postJson(tokens))
    expect(await refreshed.json()).toMatchObject({ userId: 'u1' })

    const me = await fetch('/auth/me', {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    })
    expect(await me.json()).toEqual({
      id: 'u1',
      username: 'ada',
      email: 'ada@example.com',
    })

    expect(dataProvider.events.map((event) => event.type)).toEqual([
      'session.created',
      'login.succeeded',
    ])
  })

  it('rolls back the tables and the events of a failed transaction', async () => {
    const dataProvider = createMemoryDataProvider({
      users: [{ id: 'u1', username: 'ada', passwordHash: 'old' }],
    })

    await expect(
      dataProvider.transaction!(async (tx) => {
        await tx.updatePasswordHash!('u1', 'new', 'old')
        await tx.recordEvent!({
          type: 'password.rehashed',
          occurredAt: new Date(),
          userId: 'u1',
          fromHasher: 'a',
          toHasher: 'b',
        })
        throw new Error('fails')
      })
    ).rejects.toThrow('fails')

    expect(dataProvider.tables.users.get('u1')?.passwordHash).toBe('old')
    expect(dataProvider.events).toEqual([])
  })

  it('runs parallel transactions one at a time', async () => {
    const dataProvider = createMemoryDataProvider({
      users: [{ id: 'u1', username: 'ada', passwordHash: '0' }],
    })

    // Read, then write: a counter of the transactions.
    await Promise.all(
      Array.from({ length: 8 }, () =>
        dataProvider.transaction!(async (tx) => {
          const account = await tx.users!.findAccount!('u1')
          const count = Number(account?.passwordHash) + 1
          await tx.users!.setPasswordHash!('u1', String(count))
        })
      )
    )

    expect(dataProvider.tables.users.get('u1')?.passwordHash).toBe('8')
  })

  it('runs the transactions of a transaction at once', async () => {
    const dataProvider = createMemoryDataProvider({
      users: [{ id: 'u1', username: 'ada', passwordHash: 'old' }],
    })

    await dataProvider.transaction!(async (tx) => {
      await tx.users!.setPasswordHash!('u1', 'outer')
      // A failed nested transaction discards its own writes only.
      await expect(
        tx.transaction!(async (nested) => {
          await nested.users!.setPasswordHash!('u1', 'nested')
          throw new Error('fails')
        })
      ).rejects.toThrow('fails')
    })

    expect(dataProvider.tables.users.get('u1')?.passwordHash).toBe('outer')
  })

  it('keeps the writes made beside a failed transaction', async () => {
    const dataProvider = createMemoryDataProvider({
      users: [
        { id: 'u1', username: 'ada', passwordHash: 'old' },
        { id: 'u2', username: 'grace', passwordHash: 'old' },
      ],
    })
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const failed = dataProvider.transaction!(async (tx) => {
      await tx.users!.setPasswordHash!('u1', 'in-transaction')
      await gate
      throw new Error('fails')
    })
    await expect
      .poll(() => dataProvider.tables.users.get('u1')?.passwordHash)
      .toBe('in-transaction')
    await dataProvider.users.setPasswordHash('u2', 'beside')
    release()

    await expect(failed).rejects.toThrow('fails')
    expect(dataProvider.tables.users.get('u1')?.passwordHash).toBe('old')
    expect(dataProvider.tables.users.get('u2')?.passwordHash).toBe('beside')
  })

  describe('single-use links under parallel requests', () => {
    const ADA: MemoryUser = {
      id: 'u1',
      username: 'ada@example.com',
      email: 'ada@example.com',
      emailVerified: true,
      passwordHash: 'plain:correct horse',
    }

    const setup = async () => {
      const outbox = createMessageOutbox()
      const auth = createAuth({
        keys,
        issuer: 'https://api.example.com',
        dataProvider: createMemoryDataProvider({ users: [ADA] }),
        password: { hasher: plainHasher },
        messages: { send: outbox.send },
        links: { baseUrl: 'https://app.example.com' },
        magicLink: true,
        passwordReset: true,
      })
      const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
      return { fetch, outbox }
    }

    it('redeems a magic link once', async () => {
      const { fetch, outbox } = await setup()
      await fetch('/auth/magic-link', postJson({ email: ADA.email }))
      await expect.poll(() => outbox.last('magic_link')).toBeDefined()
      const { token } = outbox.last('magic_link', ADA.email)!

      const statuses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch('/auth/magic-link/verify', postJson({ token })).then(
            (res) => res.status
          )
        )
      )

      expect(statuses.filter((status) => status === 200)).toHaveLength(1)
    })

    it('redeems a password reset link once', async () => {
      const { fetch, outbox } = await setup()
      await fetch('/auth/password/forgot', postJson({ email: ADA.email }))
      await expect.poll(() => outbox.last('password_reset')).toBeDefined()
      const { token } = outbox.last('password_reset', ADA.email)!

      const statuses = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          fetch(
            '/auth/password/reset',
            postJson({ token, password: `new password ${index}` })
          ).then((res) => res.status)
        )
      )

      expect(statuses.filter((status) => status === 200)).toHaveLength(1)
    })
  })

  it('rejects unknown options', () => {
    expect(() => createMemoryDataProvider({ user: [] } as never)).toThrow(
      new TypeError('createMemoryDataProvider(): unknown option "user".')
    )
  })
})
