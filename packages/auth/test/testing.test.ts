import { createTestApp } from '@dotpress/testing'
import { describe, expect, it } from 'vitest'
import { describeDataProvider } from '../src/conformance/index.js'
import { authPlugin, createAuth, hashPassword } from '../src/index.js'
import { createMemoryDataProvider } from '../src/testing/index.js'
import type { MemoryDataProvider } from '../src/testing/index.js'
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
  },
  seedUser: ({ email }) =>
    memory.users.create(
      {
        email,
        passwordHash: null,
        emailVerified: true,
        method: 'password',
        extra: {},
      },
      { ipAddress: '', userAgent: '', requestId: 'seed', clientId: undefined }
    ),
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
        await tx.updatePasswordHash!('u1', 'new')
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

  it('rejects unknown options', () => {
    expect(() => createMemoryDataProvider({ user: [] } as never)).toThrow(
      new TypeError('createMemoryDataProvider(): unknown option "user".')
    )
  })
})
