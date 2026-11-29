import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startApp, type TestApi } from './support.ts'

// The organizations of the app: each user only reaches the organizations
// they are a member of, and only their owners change them.
let api: TestApi

beforeEach(async () => {
  api = await startApp()
})

afterEach(() => api.close())

describe('organizations', () => {
  it('creates an organization, owned by its creator, for their own domain', async () => {
    await api.createUser('ada@acme.com')
    const token = await api.accessTokenOf('ada@acme.com')

    const created = await api.post(
      '/orgs',
      { id: 'acme', name: 'Acme', domain: 'acme.com' },
      token
    )
    expect(created.res.status).toBe(201)
    expect(created.body).toEqual({
      id: 'acme',
      name: 'Acme',
      domain: 'acme.com',
      sso: null,
      role: 'owner',
    })

    // The domain routes its addresses to the SSO: it must be the user's.
    const foreign = await api.post(
      '/orgs',
      { id: 'globex', name: 'Globex', domain: 'globex.com' },
      token
    )
    expect(foreign.res.status).toBe(403)
    expect(foreign.body.error).toBe('DOMAIN_NOT_OWNED')

    const taken = await api.post('/orgs', { id: 'acme', name: 'Acme' }, token)
    expect(taken.res.status).toBe(409)
  })
})

describe('tenant isolation', () => {
  const setup = async () => {
    const adaId = await api.createUser('ada@acme.com')
    const bobId = await api.createUser('bob@globex.com')
    await api.createOrganization({ id: 'acme', ownerId: adaId })
    await api.createOrganization({ id: 'globex', ownerId: bobId })
    const ada = await api.accessTokenOf('ada@acme.com')
    const bob = await api.accessTokenOf('bob@globex.com')
    const project = await api.post(
      '/orgs/acme/projects',
      { name: 'Roadmap' },
      ada
    )
    expect(project.res.status).toBe(201)
    return { ada, bob, projectId: project.body.id }
  }

  it('hides the organizations of others: 404, not 403', async () => {
    const { ada, bob, projectId } = await setup()

    expect((await api.get('/orgs/acme/projects', bob)).res.status).toBe(404)
    expect(
      (await api.post('/orgs/acme/projects', { name: 'Forged' }, bob)).res
        .status
    ).toBe(404)
    expect(
      (
        await api.call(
          'DELETE',
          `/orgs/acme/projects/${projectId}`,
          undefined,
          bob
        )
      ).res.status
    ).toBe(404)
    // A project of Acme is not found through Globex either.
    expect(
      (
        await api.call(
          'DELETE',
          `/orgs/globex/projects/${projectId}`,
          undefined,
          bob
        )
      ).body.error
    ).toBe('NOT_FOUND')

    expect((await api.get('/orgs', bob)).body).toMatchObject([
      { id: 'globex', role: 'owner' },
    ])
    expect((await api.get('/orgs/acme/projects', ada)).body).toMatchObject([
      { id: projectId, name: 'Roadmap', organizationId: 'acme' },
    ])
  })

  it('lets a member read and create, and the owners only delete', async () => {
    const { ada, bob, projectId } = await setup()

    const added = await api.post(
      '/orgs/acme/members',
      { email: 'bob@globex.com' },
      ada
    )
    expect(added.res.status).toBe(201)

    expect((await api.get('/orgs/acme/projects', bob)).body).toHaveLength(1)
    const removed = await api.call(
      'DELETE',
      `/orgs/acme/projects/${projectId}`,
      undefined,
      bob
    )
    expect(removed.res.status).toBe(403)
    expect(removed.body.error).toBe('OWNER_REQUIRED')
  })
})

describe('impersonation', () => {
  const setup = async () => {
    await api.createUser('root@example.com', { role: 'admin' })
    const adaId = await api.createUser('ada@acme.com')
    await api.createOrganization({ id: 'acme', ownerId: adaId })
    const admin = await api.accessTokenOf('root@example.com')
    return { admin, adaId }
  }

  it('opens a session as a user, marked with the admin', async () => {
    const { admin, adaId } = await setup()

    const started = await api.post(
      '/admin/impersonate',
      { userId: adaId },
      admin
    )
    expect(started.res.status).toBe(200)
    const token = started.body.accessToken
    expect((await api.get('/auth/me', token)).body.email).toBe('ada@acme.com')
    expect((await api.get('/orgs/acme/projects', token)).res.status).toBe(200)

    // The routes guarded by forbidImpersonation refuse it.
    const sso = await api.call(
      'PUT',
      '/orgs/acme/sso',
      {
        connection: {
          protocol: 'oidc',
          issuer: 'https://idp.acme.com',
          clientId: 'client',
          clientSecret: 'secret',
        },
      },
      token
    )
    expect(sso.res.status).toBe(403)
    expect(sso.body.error).toBe('IMPERSONATION_FORBIDDEN')

    // The audit log records who acted.
    const events = await api.get('/admin/audit-events', admin)
    expect(events.body).toContainEqual(
      expect.objectContaining({
        type: 'session.created',
        userId: adaId,
        method: 'impersonation',
        actorId: expect.any(String),
      })
    )

    const ended = await api.post('/impersonation/end', {}, token)
    expect(ended.body).toEqual({ status: 'ended' })
    expect((await api.get('/auth/me', token)).res.status).toBe(401)
  })

  it('is reserved to the admins, and spares the admins', async () => {
    const { admin, adaId } = await setup()
    const ada = await api.accessTokenOf('ada@acme.com')
    const root = await api.tenants.findUserByEmail('root@example.com')

    const forbidden = await api.post(
      '/admin/impersonate',
      { userId: adaId },
      ada
    )
    expect(forbidden.res.status).toBe(403)

    const anotherAdmin = await api.post(
      '/admin/impersonate',
      { userId: root!.id },
      admin
    )
    expect(anotherAdmin.body.error).toBe('IMPERSONATION_FORBIDDEN')
  })
})
