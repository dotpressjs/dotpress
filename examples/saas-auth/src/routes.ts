import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import {
  forbidImpersonation,
  requireAuth,
  requireMfa,
  requireRecentAuth,
  requireRole,
  type Auth,
  type SessionsService,
  type SsoConnection,
} from '@dotpress/auth'
import { createSso, ssoRejected } from '@dotpress/auth/sso'
import {
  badRequestError,
  conflictError,
  createRouter,
  defineMiddleware,
  errorResponse,
  notFoundError,
  tooManyRequestsError,
  unauthorizedError,
  type RateLimitStore,
} from '@dotpress/core'
import {
  sameConnection,
  type Organization,
  type OrgRole,
  type TenantStore,
} from './db/tenants.ts'

const ORG_NOT_FOUND = 'Organization not found'

/** Organizations a user may own: creating them is not a way to spam. */
export const MAX_OWNED_ORGANIZATIONS = 5
/** Invitations an owner may send per day, every organization included. */
export const INVITATIONS_PER_DAY = 20
/** DNS checks of a domain per hour. */
const DOMAIN_CHECKS_PER_HOUR = 10
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Domains of public mailbox providers: their addresses belong to unrelated
 * people, so no organization may claim them. A short list: a real app
 * uses a maintained one.
 */
export const PUBLIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.de',
  'web.de',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'zoho.com',
  'fastmail.com',
  'hey.com',
  'qq.com',
  '163.com',
  'orange.fr',
  'free.fr',
])

/** The TXT records of a host name, like `dns.resolveTxt()` of `node:dns/promises`. */
export type ResolveTxt = (hostname: string) => Promise<string[][]>

/** An invitation to send by email. */
export interface InvitationMessage {
  to: string
  organization: string
  role: OrgRole
  /** The page of the front-end that accepts it, with its token. */
  url: string
}

export interface OrgsRouterOptions {
  tenants: TenantStore
  /** Ends the sessions an enforcement no longer allows. */
  sessions: SessionsService
  /** Counters of the invitations and of the DNS checks. */
  rateLimits: RateLimitStore
  /** Reads the DNS records proving the domains. */
  resolveTxt: ResolveTxt
  /** Sends the email of an invitation. */
  sendInvitation: (message: InvitationMessage) => Promise<void>
  /** Public URL of the API: base of the SSO routes. */
  apiUrl: string
  /** URL of the front-end: the invitation links open it. */
  appUrl: string
}

/** The host name of the TXT record proving a domain. */
export const domainRecordOf = (domain: string) =>
  `_dotpress-challenge.${domain}`

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex')

/** What the API shows of an organization: never the client secret of its IdP. */
const toPublicOrganization = (org: Organization) => ({
  id: org.id,
  name: org.name,
  domain: org.domain,
  domainVerified: org.domainVerifiedAt !== null,
  sso: org.sso
    ? {
        protocol: org.sso.connection.protocol,
        enabled: org.sso.connection.enabled,
        enforced: org.sso.enforced,
        jit: org.sso.jit,
        tested: org.ssoTestedAt !== null,
      }
    : null,
  // The stored connection does not open: an owner sets it again.
  ssoUnavailable: org.ssoUnavailable,
})

/** For the owners: the TXT record to publish, until the domain is proven. */
const withDomainVerification = (org: Organization) => ({
  ...toPublicOrganization(org),
  domainVerification:
    org.domain && org.domainChallenge && !org.domainVerifiedAt
      ? {
          type: 'TXT',
          name: domainRecordOf(org.domain),
          value: org.domainChallenge,
        }
      : null,
})

/** Counts an attempt: false once `limit` is passed within the window. */
const allow = async (
  store: RateLimitStore,
  key: string,
  limit: number,
  windowSeconds: number
) => (await store.increment(key, windowSeconds)).count <= limit

/**
 * Checks a connection as `createSso()` does at login, and the SAML
 * certificates: a broken connection is refused before it is stored. The
 * error message names the field.
 */
const connectionError = (
  connection: SsoConnection,
  apiUrl: string
): string | undefined => {
  try {
    createSso({
      baseUrl: `${apiUrl}/auth`,
      connections: [connection],
      resolveUser: () => Promise.reject(ssoRejected('VALIDATION_ONLY')),
    })
  } catch (error) {
    if (error instanceof TypeError) return error.message
    throw error
  }
  if (connection.protocol === 'saml') {
    for (const certificate of connection.idpCertificates) {
      try {
        new X509Certificate(
          certificate.includes('-----BEGIN')
            ? certificate
            : `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----`
        )
      } catch {
        return 'idpCertificates: a certificate is not a valid X.509 certificate.'
      }
    }
  }
  return undefined
}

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

/** Organizations, their members, invitations, projects and SSO connection. */
export const orgsRouter = ({
  tenants,
  sessions,
  rateLimits,
  resolveTxt,
  sendInvitation,
  apiUrl,
  appUrl,
}: OrgsRouterOptions) => {
  const router = createRouter()
  const orgs = router.createGroup('/orgs', [requireAuth])

  orgs.defineRoute({
    path: '/',
    handler: async ({ user }) =>
      (await tenants.listOrganizations(user.id)).map((org) =>
        org.role === 'owner'
          ? { ...withDomainVerification(org), role: org.role }
          : { ...toPublicOrganization(org), role: org.role }
      ),
  })

  // The domain is a claim until a DNS TXT record proves it: the answer
  // gives the record to publish, then POST /orgs/:orgId/domain/verify.
  orgs.defineRoute({
    method: 'post',
    path: '/',
    status: 201,
    schema: (z) => ({
      body: z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
        name: z.string().trim().min(1).max(100),
        domain: z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
          )
          .optional(),
      }),
    }),
    handler: async ({ req, user }) => {
      const { id, name, domain } = req.body
      if (domain !== undefined && PUBLIC_EMAIL_DOMAINS.has(domain)) {
        return errorResponse(
          403,
          'PUBLIC_EMAIL_DOMAIN',
          'The domain of a public mailbox provider belongs to no organization.'
        )
      }
      if (
        (await tenants.countOwnedOrganizations(user.id)) >=
        MAX_OWNED_ORGANIZATIONS
      ) {
        return errorResponse(
          403,
          'ORGANIZATION_LIMIT',
          `A user owns ${MAX_OWNED_ORGANIZATIONS} organizations at most.`
        )
      }
      const org = await tenants.createOrganization({
        id,
        name,
        domain: domain ?? null,
        domainChallenge:
          domain === undefined
            ? null
            : `dotpress-domain-verification=${randomBytes(24).toString('base64url')}`,
        ownerId: user.id,
      })
      if (org === 'taken') return conflictError('This id is taken.')
      return { ...withDomainVerification(org), role: 'owner' }
    },
  })

  // Accepts an invitation, with the token of its email: the invited
  // address only, once verified.
  router.defineRoute({
    method: 'post',
    path: '/invitations/accept',
    middlewares: [requireAuth, forbidImpersonation],
    schema: (z) => ({ body: z.object({ token: z.string().min(1).max(200) }) }),
    handler: async ({ req, user }) => {
      const account = await tenants.findUserById(user.id)
      if (account?.email_verified !== 1) {
        return errorResponse(
          403,
          'EMAIL_NOT_VERIFIED',
          'Verify your address before accepting an invitation.'
        )
      }
      const accepted = await tenants.acceptInvitation(sha256(req.body.token), {
        id: account.id,
        email: account.email,
      })
      if (!accepted) {
        return errorResponse(
          400,
          'INVALID_INVITATION',
          'This invitation is invalid, expired, used, or for another address.'
        )
      }
      return accepted
    },
  })

  const org = orgs.createGroup('/:orgId', [requireMember(tenants)])

  // Checks the TXT record of the domain: once found, the domain routes its
  // addresses to the SSO of the organization.
  org.defineRoute({
    method: 'post',
    path: '/domain/verify',
    middlewares: [requireOwner(tenants), forbidImpersonation],
    handler: async ({ req }) => {
      const { orgId } = req.params
      const found = await tenants.findOrganization(orgId)
      if (!found) return notFoundError(ORG_NOT_FOUND)
      if (!found.domain || !found.domainChallenge) {
        return badRequestError('The organization claims no domain.')
      }
      if (found.domainVerifiedAt) return withDomainVerification(found)
      if (
        !(await allow(
          rateLimits,
          `domain-verify:${orgId}`,
          DOMAIN_CHECKS_PER_HOUR,
          3600
        ))
      ) {
        return tooManyRequestsError('Too many checks: try again later.')
      }
      const records = await resolveTxt(domainRecordOf(found.domain)).catch(
        (): string[][] => []
      )
      // A long TXT record arrives in chunks of 255 characters.
      if (
        !records.some((chunks) => chunks.join('') === found.domainChallenge)
      ) {
        return errorResponse(
          422,
          'DOMAIN_NOT_VERIFIED',
          `No TXT record ${domainRecordOf(found.domain)} with the expected value.`
        )
      }
      if ((await tenants.markDomainVerified(orgId)) === 'taken') {
        return conflictError('Another organization proved this domain.')
      }
      const verified = await tenants.findOrganization(orgId)
      return verified
        ? withDomainVerification(verified)
        : notFoundError(ORG_NOT_FOUND)
    },
  })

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

  // Invites an address: the same answer whether it has an account, is
  // already a member, or neither (no account oracle). The invited person
  // accepts with the link of the email.
  org.defineRoute({
    method: 'post',
    path: '/invitations',
    status: 202,
    middlewares: [requireOwner(tenants), forbidImpersonation],
    schema: (z) => ({
      body: z.object({
        email: z.email(),
        role: z.enum(['owner', 'member']).default('member'),
      }),
    }),
    handler: async ({ req, user }) => {
      const { orgId } = req.params
      const { email, role } = req.body
      if (
        !(await allow(
          rateLimits,
          `invitations:${user.id}`,
          INVITATIONS_PER_DAY,
          24 * 3600
        ))
      ) {
        return tooManyRequestsError('Too many invitations: try again later.')
      }
      const found = await tenants.findOrganization(orgId)
      if (!found) return notFoundError(ORG_NOT_FOUND)
      const invited = await tenants.findUserByEmail(email)
      if (!invited || !(await tenants.findRole(orgId, invited.id))) {
        const token = randomBytes(32).toString('base64url')
        await tenants.createInvitation({
          orgId,
          email,
          role,
          tokenHash: sha256(token),
          invitedBy: user.id,
          expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
        })
        const url = new URL('/invitations/accept', appUrl)
        url.searchParams.set('token', token)
        await sendInvitation({
          to: email,
          organization: found.name,
          role,
          url: url.href,
        })
      }
      return { status: 'invitation_sent' }
    },
  })

  // The SSO connection decides who logs in for the domain: changing it
  // asks a proven domain, and a second factor verified within 10 minutes.
  // Enforcing it ends the sessions the addresses of the domain opened
  // another way, their refresh tokens included.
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
            // The IdP verifies every address it sends, but sends no
            // `email_verified` claim (an explicit `false` still refuses).
            trustEmail: z.boolean().optional(),
            enabled: z.boolean().default(true),
          }),
          z.object({
            protocol: z.literal('saml'),
            idpEntityId: z.string().min(1),
            idpSsoUrl: z.url({ protocol: /^https$/ }),
            idpCertificates: z.array(z.string().min(1)).min(1),
            wantAssertionsSigned: z.boolean().optional(),
            allowIdpInitiated: z.boolean().optional(),
            // The IdP verifies the addresses it asserts: without it, a SAML
            // login never matches an account by its address.
            trustEmail: z.boolean().optional(),
            enabled: z.boolean().default(true),
          }),
        ]),
        enforced: z.boolean().default(false),
        jit: z.boolean().default(false),
      }),
    }),
    handler: async ({ req }) => {
      const { orgId } = req.params
      const { enforced, jit } = req.body
      const found = await tenants.findOrganization(orgId)
      if (!found) return notFoundError(ORG_NOT_FOUND)
      if (!found.domain || !found.domainVerifiedAt) {
        return errorResponse(
          403,
          'DOMAIN_NOT_VERIFIED',
          'Prove the domain of the organization first: POST /orgs/:orgId/domain/verify.'
        )
      }
      const connection: SsoConnection = { ...req.body.connection, id: orgId }
      const invalid = connectionError(connection, apiUrl)
      if (invalid) {
        return errorResponse(400, 'INVALID_SSO_CONNECTION', invalid)
      }
      // A broken connection, enforced, would lock the whole domain out:
      // an owner logs in with it first.
      if (
        enforced &&
        !(
          found.sso &&
          found.ssoTestedAt &&
          sameConnection(found.sso.connection, connection)
        )
      ) {
        return errorResponse(
          409,
          'SSO_NOT_TESTED',
          'Log in with this connection as an owner before enforcing it.'
        )
      }
      await tenants.configureSso(orgId, { connection, enforced, jit })
      if (enforced) {
        for (const userId of await tenants.listUserIdsByDomain(found.domain)) {
          for (const session of await sessions.list(userId)) {
            // An impersonation session belongs to the support staff.
            if (session.method !== 'sso' && !session.actor) {
              await sessions.revoke(session.id, 'sso_enforced')
            }
          }
        }
      }
      const updated = await tenants.findOrganization(orgId)
      return updated
        ? toPublicOrganization(updated)
        : notFoundError(ORG_NOT_FOUND)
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
    handler: async ({ req, user, auth: session, requestId }) => {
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
        // The session record and the audit log keep where it came from.
        meta: {
          ipAddress: req.ip ?? '',
          userAgent: req.header('user-agent') ?? '',
          requestId,
          clientId: session.clientId,
        },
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
