import {
  forbidImpersonation,
  requireAuth,
  requireMfa,
  requireRecentAuth,
  requireRole,
  type Auth,
} from '@dotpress/auth'
import {
  badRequestError,
  conflictError,
  createRouter,
  defineMiddleware,
  errorResponse,
  notFoundError,
  unauthorizedError,
} from '@dotpress/core'
import { domainOf, type Organization, type TenantStore } from './db/tenants.ts'

const ORG_NOT_FOUND = 'Organization not found'

/** What the API shows of an organization: never the client secret of its IdP. */
const toPublicOrganization = (org: Organization) => ({
  id: org.id,
  name: org.name,
  domain: org.domain,
  sso: org.sso
    ? {
        protocol: org.sso.connection.protocol,
        enabled: org.sso.connection.enabled,
        enforced: org.sso.enforced,
        jit: org.sso.jit,
      }
    : null,
})

/**
 * Members only: the organizations of others answer 404, not 403, so that
 * their existence is not revealed.
 */
const requireMember = (tenants: TenantStore) =>
  defineMiddleware(async (ctx) => {
    const { orgId } = ctx.req.params
    if (!ctx.user) return unauthorizedError()
    if (!orgId || !(await tenants.findRole(orgId, ctx.user.id))) {
      return notFoundError(ORG_NOT_FOUND)
    }
  })

/** The owners of the organization: its settings, the deletions. */
const requireOwner = (tenants: TenantStore) =>
  defineMiddleware(async (ctx) => {
    const { orgId } = ctx.req.params
    if (!ctx.user) return unauthorizedError()
    if (!orgId || (await tenants.findRole(orgId, ctx.user.id)) !== 'owner') {
      return errorResponse(403, 'OWNER_REQUIRED', 'Owners only.')
    }
  })

/** Organizations, their members, projects and SSO connection. */
export const orgsRouter = (tenants: TenantStore) => {
  const router = createRouter()
  const orgs = router.createGroup('/orgs', [requireAuth])

  orgs.defineRoute({
    path: '/',
    handler: async ({ user }) =>
      (await tenants.listOrganizations(user.id)).map((org) => ({
        ...toPublicOrganization(org),
        role: org.role,
      })),
  })

  orgs.defineRoute({
    method: 'post',
    path: '/',
    status: 201,
    schema: (z) => ({
      body: z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
        name: z.string().trim().min(1).max(100),
        domain: z.string().trim().toLowerCase().optional(),
      }),
    }),
    handler: async ({ req, user }) => {
      const { id, name, domain } = req.body
      // The domain routes its addresses to the SSO of the organization: it
      // must be the one of its creator. In production, prove it with a DNS
      // record instead.
      if (domain !== undefined && domain !== domainOf(user.email)) {
        return errorResponse(
          403,
          'DOMAIN_NOT_OWNED',
          'The domain must be the one of your email address.'
        )
      }
      const org = await tenants.createOrganization({
        id,
        name,
        domain: domain ?? null,
        ownerId: user.id,
      })
      if (org === 'taken') {
        return conflictError('This id or domain is taken.')
      }
      return { ...toPublicOrganization(org), role: 'owner' }
    },
  })

  const org = orgs.createGroup('/:orgId', [requireMember(tenants)])

  org.defineRoute({
    path: '/projects',
    handler: ({ req }) => tenants.listProjects(req.params.orgId),
  })

  org.defineRoute({
    method: 'post',
    path: '/projects',
    status: 201,
    schema: (z) => ({
      body: z.object({ name: z.string().trim().min(1).max(100) }),
    }),
    handler: ({ req, user }) =>
      tenants.createProject(req.params.orgId, req.body.name, user.id),
  })

  // A deletion asks a recent login, or a step-up (POST /auth/step-up).
  org.defineRoute({
    method: 'delete',
    path: '/projects/:projectId',
    middlewares: [requireOwner(tenants), requireRecentAuth({ maxAge: '10m' })],
    handler: async ({ req }) =>
      (await tenants.deleteProject(req.params.orgId, req.params.projectId))
        ? { status: 'deleted' }
        : notFoundError('Project not found'),
  })

  // Adds an existing account to the organization.
  org.defineRoute({
    method: 'post',
    path: '/members',
    status: 201,
    middlewares: [requireOwner(tenants)],
    schema: (z) => ({
      body: z.object({
        email: z.email(),
        role: z.enum(['owner', 'member']).default('member'),
      }),
    }),
    handler: async ({ req }) => {
      const member = await tenants.findUserByEmail(req.body.email)
      if (!member) return notFoundError('No account uses this address.')
      await tenants.addMember(req.params.orgId, member.id, req.body.role)
      return { userId: member.id, role: req.body.role }
    },
  })

  // The SSO connection decides who logs in for the domain: changing it
  // asks a second factor verified within 10 minutes.
  org.defineRoute({
    method: 'put',
    path: '/sso',
    middlewares: [
      requireOwner(tenants),
      forbidImpersonation,
      requireMfa({ maxAge: '10m' }),
    ],
    schema: (z) => ({
      body: z.object({
        connection: z.discriminatedUnion('protocol', [
          z.object({
            protocol: z.literal('oidc'),
            issuer: z.url({ protocol: /^https$/ }),
            clientId: z.string().min(1),
            clientSecret: z.string().min(1),
            scopes: z.array(z.string()).optional(),
            enabled: z.boolean().default(true),
          }),
          z.object({
            protocol: z.literal('saml'),
            idpEntityId: z.string().min(1),
            idpSsoUrl: z.url({ protocol: /^https$/ }),
            idpCertificates: z.array(z.string().min(1)).min(1),
            wantAssertionsSigned: z.boolean().optional(),
            allowIdpInitiated: z.boolean().optional(),
            enabled: z.boolean().default(true),
          }),
        ]),
        enforced: z.boolean().default(false),
        jit: z.boolean().default(false),
      }),
    }),
    handler: async ({ req }) => {
      const { orgId } = req.params
      const { connection, enforced, jit } = req.body
      await tenants.configureSso(orgId, {
        connection: { ...connection, id: orgId },
        enforced,
        jit,
      })
      const org = await tenants.findOrganization(orgId)
      return org ? toPublicOrganization(org) : notFoundError(ORG_NOT_FOUND)
    },
  })

  org.defineRoute({
    method: 'delete',
    path: '/sso',
    middlewares: [
      requireOwner(tenants),
      forbidImpersonation,
      requireMfa({ maxAge: '10m' }),
    ],
    handler: async ({ req }) => {
      await tenants.configureSso(req.params.orgId, null)
      return { status: 'removed' }
    },
  })

  return router
}

/** Support tools: the administrators (the `admin` role) only. */
export const adminRouter = (auth: Auth, tenants: TenantStore) => {
  const router = createRouter()
  const admin = router.createGroup('/admin', [requireRole('admin')])

  // A session as another user, to see what they see. The admin logged in
  // recently, as themselves; the session ends after 30 minutes, its
  // tokens carry the admin (`act` claim), and the routes guarded by
  // forbidImpersonation refuse it.
  admin.defineRoute({
    method: 'post',
    path: '/impersonate',
    middlewares: [forbidImpersonation, requireRecentAuth({ maxAge: '10m' })],
    schema: (z) => ({ body: z.object({ userId: z.string().min(1) }) }),
    handler: async ({ req, user, auth: session }) => {
      const target = await tenants.findUserById(req.body.userId)
      if (!target) return notFoundError('User not found')
      if (target.role === 'admin') {
        return errorResponse(
          403,
          'IMPERSONATION_FORBIDDEN',
          'Administrators cannot be impersonated.'
        )
      }
      const tokens = await auth.sessions.impersonate({
        actorId: user.id,
        userId: target.id,
        absoluteTimeout: '30m',
        ...(session.clientId && { clientId: session.clientId }),
      })
      return {
        userId: target.id,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        sessionExpiresAt: tokens.sessionExpiresAt,
      }
    },
  })

  admin.defineRoute({
    path: '/audit-events',
    handler: () => tenants.listAuditEvents(50),
  })

  // Ends the impersonation of the current session, before its timeout.
  router.defineRoute({
    method: 'post',
    path: '/impersonation/end',
    middlewares: [requireAuth],
    handler: async ({ auth: session }) => {
      if (!session.actor) return badRequestError('Not an impersonation.')
      await auth.sessions.endImpersonation(session.sessionId)
      return { status: 'ended' }
    },
  })

  return router
}
