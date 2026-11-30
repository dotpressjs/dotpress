import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INVITATIONS_PER_DAY, MAX_OWNED_ORGANIZATIONS } from '../src/routes.ts'
import { startApp, type TestApi } from './support.ts'

// The organizations of the app: each user only reaches the organizations
// they are a member of, and only their owners change them.
let api: TestApi
/** The TXT records the DNS answers, by host name. */
let txtRecords: Record<string, string[][]>

beforeEach(async () => {
  txtRecords = {}
  api = await startApp({ txtRecords })
})

afterEach(() => api.close())

describe('organizations', () => {
  it('creates an organization, owned by its creator, its domain unproven', async () => {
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
      domainVerified: false,
      domainVerification: {
        type: 'TXT',
        name: '_dotpress-challenge.acme.com',
        value: expect.stringMatching(/^dotpress-domain-verification=.{32}$/),
      },
      sso: null,
      ssoUnavailable: false,
      role: 'owner',
    })

    const taken = await api.post('/orgs', { id: 'acme', name: 'Acme' }, token)
    expect(taken.res.status).toBe(409)
  })

  it('proves the domain with a DNS TXT record', async () => {
    await api.createUser('ada@acme.com')
    const token = await api.accessTokenOf('ada@acme.com')
    const created = await api.post(
      '/orgs',
      { id: 'acme', name: 'Acme', domain: 'acme.com' },
      token
    )
    const { name, value } = created.body.domainVerification!

    const missing = await api.post('/orgs/acme/domain/verify', {}, token)
    expect(missing.res.status).toBe(422)
    expect(missing.body.error).toBe('DOMAIN_NOT_VERIFIED')
    expect(
      (await api.post('/auth/sso/discover', { email: 'bob@acme.com' })).body
    ).toEqual({ connectionId: null })

    // A long record arrives in chunks.
    txtRecords[name] = [['unrelated'], [value.slice(0, 20), value.slice(20)]]
    const verified = await api.post('/orgs/acme/domain/verify', {}, token)
    expect(verified.res.status).toBe(200)
    expect(verified.body).toMatchObject({
      domainVerified: true,
      domainVerification: null,
    })

    // Another organization claims the domain: it never proves it.
    await api.createUser('eve@acme.com')
    const eve = await api.accessTokenOf('eve@acme.com')
    const rival = await api.post(
      '/orgs',
      { id: 'acme-rival', name: 'Rival', domain: 'acme.com' },
      eve
    )
    expect(rival.res.status).toBe(201)
    txtRecords[name] = [[rival.body.domainVerification!.value]]
    const conflict = await api.post('/orgs/acme-rival/domain/verify', {}, eve)
    expect(conflict.res.status).toBe(409)
  })

  it('refuses the domains of public mailbox providers', async () => {
    await api.createUser('eve@gmail.com')
    const token = await api.accessTokenOf('eve@gmail.com')
    const refused = await api.post(
      '/orgs',
      { id: 'evil', name: 'Evil', domain: 'gmail.com' },
      token
    )
    expect(refused.res.status).toBe(403)
    expect(refused.body.error).toBe('PUBLIC_EMAIL_DOMAIN')
  })

  it('caps the organizations a user owns', async () => {
    await api.createUser('ada@acme.com')
    const token = await api.accessTokenOf('ada@acme.com')
    for (let i = 0; i < MAX_OWNED_ORGANIZATIONS; i++) {
      const created = await api.post(
        '/orgs',
        { id: `org-${i}`, name: `Org ${i}` },
        token
      )
      expect(created.res.status).toBe(201)
    }
    const refused = await api.post(
      '/orgs',
      { id: 'one-more', name: 'One more' },
      token
    )
    expect(refused.res.status).toBe(403)
    expect(refused.body.error).toBe('ORGANIZATION_LIMIT')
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

    // Bob joins with the link of his invitation, once.
    const invited = await api.post(
      '/orgs/acme/invitations',
      { email: 'bob@globex.com' },
      ada
    )
    expect(invited.res.status).toBe(202)
    const [invitation] = api.invitations
    expect(invitation).toMatchObject({
      to: 'bob@globex.com',
      organization: 'acme',
      role: 'member',
    })
    const token = new URL(invitation!.url).searchParams.get('token')
    // Another account cannot use it.
    await api.createUser('eve@example.com')
    const eve = await api.accessTokenOf('eve@example.com')
    expect(
      (await api.post('/invitations/accept', { token }, eve)).body.error
    ).toBe('INVALID_INVITATION')
    const accepted = await api.post('/invitations/accept', { token }, bob)
    expect(accepted.body).toEqual({ orgId: 'acme', role: 'member' })
    expect(
      (await api.post('/invitations/accept', { token }, bob)).body.error
    ).toBe('INVALID_INVITATION')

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

  it('limits the invitations of an owner', async () => {
    const { ada } = await setup()
    for (let i = 0; i < INVITATIONS_PER_DAY; i++) {
      const invited = await api.post(
        '/orgs/acme/invitations',
        { email: `user-${i}@example.com` },
        ada
      )
      expect(invited.res.status).toBe(202)
    }
    const refused = await api.post(
      '/orgs/acme/invitations',
      { email: 'one-more@example.com' },
      ada
    )
    expect(refused.res.status).toBe(429)
    expect(api.invitations).toHaveLength(INVITATIONS_PER_DAY)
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
