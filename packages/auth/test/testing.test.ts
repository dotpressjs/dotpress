import { createTestApp } from '@dotpress/testing'
import { describe, expect, it } from 'vitest'
import { describeDataProvider } from '../src/conformance/index.js'
import { authPlugin, createAuth, hashPassword } from '../src/index.js'
import { createMemoryDataProvider } from '../src/testing/index.js'
import { keys, plainHasher, postJson } from './support.js'

describeDataProvider({
  name: 'createMemoryDataProvider() conformance',
  create: () => createMemoryDataProvider(),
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
