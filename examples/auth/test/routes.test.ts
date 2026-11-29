import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bearer, startApp, type TestApi } from './support.ts'

let api: TestApi

beforeEach(async () => {
  api = await startApp()
})

afterEach(() => api.close())

describe('authorization', () => {
  it('keeps the notes of each user private', async () => {
    await api.createUser('alice@example.com')
    await api.createUser('bob@example.com')
    const alice = await api.loginTokens('alice@example.com')
    const bob = await api.loginTokens('bob@example.com')

    const created = await api.post(
      '/notes',
      { text: 'Private' },
      bearer(alice.accessToken)
    )
    const note = (await created.json()) as { id: string }

    // 404, not 403: the note of another user does not exist for bob.
    const read = await api.request(`/notes/${note.id}`, {
      headers: bearer(bob.accessToken),
    })
    expect(read.status).toBe(404)

    const list = await api.request('/notes', {
      headers: bearer(bob.accessToken),
    })
    expect(await list.json()).toEqual([])
  })

  it('reserves the admin routes to the admin role', async () => {
    await api.createUser('alice@example.com')
    await api.createUser('root@example.com', 'admin')
    const user = await api.loginTokens('alice@example.com')
    const admin = await api.loginTokens('root@example.com')

    expect((await api.request('/admin/users')).status).toBe(401)

    const forbidden = await api.request('/admin/users', {
      headers: bearer(user.accessToken),
    })
    expect(forbidden.status).toBe(403)

    const allowed = await api.request('/admin/users', {
      headers: bearer(admin.accessToken),
    })
    expect(allowed.status).toBe(200)
    const users = (await allowed.json()) as Record<string, unknown>[]
    expect(users.map((item) => item.email).sort()).toEqual([
      'alice@example.com',
      'root@example.com',
    ])
    // The response schema never returns the password hashes.
    expect(users[0]).not.toHaveProperty('passwordHash')
  })
})

describe('documentation', () => {
  it('documents the guarded routes as secured by a bearer token', async () => {
    const res = await api.request('/openapi.json')
    const document = (await res.json()) as {
      components: { securitySchemes: Record<string, unknown> }
      paths: Record<string, Record<string, { security?: unknown }>>
    }

    expect(document.components.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    })
    expect(document.paths['/notes']?.get?.security).toEqual([
      { bearerAuth: [] },
    ])
    expect(document.paths['/auth/sign-up']?.post).toBeDefined()
    expect(document.paths['/auth/sign-up']?.post?.security).toBeUndefined()
  })
})
