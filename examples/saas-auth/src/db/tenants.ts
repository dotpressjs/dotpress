import { randomUUID } from 'node:crypto'
import type { SsoConnection } from '@dotpress/auth'
import type { Logger } from '@dotpress/core'
import type { SecretCipher } from '../secret-cipher.ts'
import { iso, isUniqueViolation, json, type Database } from './database.ts'
import { normalizeEmail, type UserRow } from './provider.ts'

export type OrgRole = 'owner' | 'member'

/** The SSO settings of an organization, edited by its owners. */
export interface OrgSso {
  /** Its id is the id of the organization. */
  connection: SsoConnection
  /** The addresses of the domain log in with the IdP only. */
  enforced: boolean
  /** Just-in-time provisioning: an SSO login creates the member. */
  jit: boolean
}

export interface Organization {
  id: string
  name: string
  domain: string | null
  /** Value of the TXT record proving the domain. */
  domainChallenge: string | null
  /** When the domain was proven; null: a claim, trusted for nothing. */
  domainVerifiedAt: string | null
  /** Undefined without a connection, or while it is unavailable. */
  sso: OrgSso | undefined
  /**
   * A connection is stored, but its client secret does not open (its key
   * is gone): no SSO login, no enforcement, until an owner sets it again.
   */
  ssoUnavailable: boolean
  /** When an owner logged in with the current SSO connection. */
  ssoTestedAt: string | null
  createdAt: string
}

export interface Project {
  id: string
  organizationId: string
  name: string
  createdBy: string | null
  createdAt: string
}

interface OrganizationRow {
  id: string
  name: string
  domain: string | null
  domain_challenge: string | null
  domain_verified_at: string | null
  sso_connection: string | null
  sso_enforced: number
  sso_jit: number
  sso_tested_at: string | null
  created_at: string
}

interface ProjectRow {
  id: string
  organization_id: string
  name: string
  created_by: string | null
  created_at: string
}

const toProject = (row: ProjectRow): Project => ({
  id: row.id,
  organizationId: row.organization_id,
  name: row.name,
  createdBy: row.created_by,
  createdAt: row.created_at,
})

export interface NewUser {
  email: string
  passwordHash: string | null
  emailVerified: boolean
  role?: 'user' | 'admin'
  name?: string | null
}

export interface NewInvitation {
  orgId: string
  email: string
  role: OrgRole
  /** SHA-256 of the token sent by email. */
  tokenHash: string
  invitedBy: string
  expiresAt: Date
}

/** The domain of an address, lowercase. */
export const domainOf = (email: string) =>
  normalizeEmail(email).split('@').at(-1) ?? ''

/** A JSON text of a value, with its keys sorted: equal values, equal texts. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) =>
    field && typeof field === 'object' && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : field
  )

/** Whether two connections have the same settings. */
export const sameConnection = (a: SsoConnection, b: SsoConnection) =>
  canonical(a) === canonical(b)

export interface AuditEvent {
  type: string
  userId: string | null
  sessionId: string | null
  occurredAt: string
  [field: string]: unknown
}

/** Reads and writes of the tables of the app. */
export interface TenantStore {
  /** Creates an account directly: an administrator, a test user. */
  createUser(input: NewUser): Promise<{ id: string }>
  findUserById(id: string): Promise<UserRow | undefined>
  findUserByEmail(email: string): Promise<UserRow | undefined>
  /** The ids of the accounts whose address is in a domain. */
  listUserIdsByDomain(domain: string): Promise<string[]>
  /**
   * Just-in-time provisioning of an SSO login: the account and its
   * membership, together.
   */
  createMember(orgId: string, input: NewUser): Promise<{ id: string }>
  /**
   * Creates an organization owned by its creator, its domain unverified;
   * 'taken' for an id in use.
   */
  createOrganization(input: {
    id: string
    name: string
    domain: string | null
    domainChallenge: string | null
    ownerId: string
  }): Promise<Organization | 'taken'>
  /** The number of organizations a user owns. */
  countOwnedOrganizations(userId: string): Promise<number>
  findOrganization(id: string): Promise<Organization | undefined>
  /** The organization that proved a domain. */
  findOrganizationByDomain(domain: string): Promise<Organization | undefined>
  /** Records the proof of the domain; 'taken' when another organization proved it. */
  markDomainVerified(orgId: string): Promise<'verified' | 'taken'>
  /** The organizations of a user, with the role of the user. */
  listOrganizations(
    userId: string
  ): Promise<(Organization & { role: OrgRole })[]>
  /**
   * Sets the SSO connection of an organization, or removes it with null.
   * A changed connection is untested again.
   */
  configureSso(orgId: string, sso: OrgSso | null): Promise<void>
  /** Records a login of an owner with the current connection. */
  markSsoTested(orgId: string): Promise<void>
  /** The role of a user in an organization, or undefined for a non-member. */
  findRole(orgId: string, userId: string): Promise<OrgRole | undefined>
  addMember(orgId: string, userId: string, role: OrgRole): Promise<void>
  /** Stores an invitation, replacing the pending one of the address. */
  createInvitation(input: NewInvitation): Promise<void>
  /**
   * Accepts a pending invitation of the address, once: the membership is
   * added. Undefined for an unknown, expired, used or foreign token.
   */
  acceptInvitation(
    tokenHash: string,
    user: { id: string; email: string }
  ): Promise<{ orgId: string; role: OrgRole } | undefined>
  listProjects(orgId: string): Promise<Project[]>
  createProject(orgId: string, name: string, userId: string): Promise<Project>
  /** Deletes a project of the organization: false for another one's. */
  deleteProject(orgId: string, projectId: string): Promise<boolean>
  /** The last events of the audit log, newest first. */
  listAuditEvents(limit: number): Promise<AuditEvent[]>
}

/**
 * The tables of the app: users (beside the auth flows), organizations,
 * memberships, invitations and projects. Every read and write goes through
 * `db.run()`, like the data provider. The client secrets of the SSO
 * connections are encrypted with `cipher`, bound to their organization;
 * `logger` reports the ones that no longer open.
 */
export const createTenantStore = (
  db: Database,
  cipher: SecretCipher,
  logger?: Logger
): TenantStore => {
  const secretContext = (orgId: string) => `sso-client-secret:${orgId}`

  /**
   * The stored connection, its client secret decrypted; undefined when the
   * secret does not open (its key left `AUTH_SECRET_KEY`, the row was
   * altered): the connection is then unavailable, and the other logins of
   * the domain go on.
   */
  const connectionOf = (
    row: OrganizationRow,
    stored: SsoConnection
  ): SsoConnection | undefined => {
    if (stored.protocol !== 'oidc') return stored
    try {
      return {
        ...stored,
        clientSecret: cipher.open(stored.clientSecret, secretContext(row.id)),
      }
    } catch (error) {
      logger?.error(
        { err: error, orgId: row.id },
        'The SSO client secret of an organization does not open: its connection is unavailable until an owner sets it again.'
      )
      return undefined
    }
  }

  const toOrganization = (row: OrganizationRow): Organization => {
    const connection =
      row.sso_connection === null
        ? undefined
        : connectionOf(row, JSON.parse(row.sso_connection) as SsoConnection)
    return {
      id: row.id,
      name: row.name,
      domain: row.domain,
      domainChallenge: row.domain_challenge,
      domainVerifiedAt: row.domain_verified_at,
      sso: connection && {
        connection,
        enforced: row.sso_enforced === 1,
        jit: row.sso_jit === 1,
      },
      ssoUnavailable: row.sso_connection !== null && connection === undefined,
      ssoTestedAt: row.sso_tested_at,
      createdAt: row.created_at,
    }
  }

  const findOrganizationRow = (id: string) =>
    db.get<OrganizationRow>('SELECT * FROM organizations WHERE id = ?', id)

  const insertUser = (input: NewUser) => {
    const id = randomUUID()
    db.write(
      `INSERT INTO users (id, email, email_verified, status, password_hash, role, name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      normalizeEmail(input.email),
      input.emailVerified ? 1 : 0,
      input.emailVerified ? 'active' : 'unverified',
      input.passwordHash,
      input.role ?? 'user',
      input.name ?? null,
      iso(new Date())
    )
    return id
  }

  const insertMembership = (orgId: string, userId: string, role: OrgRole) =>
    db.write(
      `INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      orgId,
      userId,
      role,
      iso(new Date())
    )

  return {
    createUser: (input) => db.run(() => ({ id: insertUser(input) })),

    findUserById: (id) =>
      db.run(() => db.get<UserRow>('SELECT * FROM users WHERE id = ?', id)),

    findUserByEmail: (email) =>
      db.run(() =>
        db.get<UserRow>(
          'SELECT * FROM users WHERE email = ?',
          normalizeEmail(email)
        )
      ),

    // The stored addresses are normalized (lowercase): the domain is their
    // end, after the `@`.
    listUserIdsByDomain: (domain) =>
      db.run(() => {
        const suffix = `@${domain.toLowerCase()}`
        return db
          .all<{ id: string }>(
            'SELECT id FROM users WHERE substr(email, -length(?)) = ?',
            suffix,
            suffix
          )
          .map((row) => row.id)
      }),

    createMember: (orgId, input) =>
      db.run(() =>
        db.atomic(() => {
          const id = insertUser(input)
          insertMembership(orgId, id, 'member')
          return { id }
        })
      ),

    createOrganization: (input) =>
      db.run(() => {
        try {
          return db.atomic(() => {
            db.write(
              `INSERT INTO organizations (id, name, domain, domain_challenge, created_at)
               VALUES (?, ?, ?, ?, ?)`,
              input.id,
              input.name,
              input.domain,
              input.domainChallenge,
              iso(new Date())
            )
            insertMembership(input.id, input.ownerId, 'owner')
            const row = findOrganizationRow(input.id)
            if (!row) {
              throw new Error(
                'organizations: the row just inserted is missing.'
              )
            }
            return toOrganization(row)
          })
        } catch (error) {
          if (isUniqueViolation(error)) return 'taken'
          throw error
        }
      }),

    countOwnedOrganizations: (userId) =>
      db.run(
        () =>
          db.get<{ count: number }>(
            "SELECT count(*) AS count FROM memberships WHERE user_id = ? AND role = 'owner'",
            userId
          )?.count ?? 0
      ),

    findOrganization: (id) =>
      db.run(() => {
        const row = findOrganizationRow(id)
        return row && toOrganization(row)
      }),

    findOrganizationByDomain: (domain) =>
      db.run(() => {
        const row = db.get<OrganizationRow>(
          'SELECT * FROM organizations WHERE domain = ? AND domain_verified_at IS NOT NULL',
          domain.toLowerCase()
        )
        return row && toOrganization(row)
      }),

    markDomainVerified: (orgId) =>
      db.run(() => {
        try {
          db.write(
            `UPDATE organizations SET domain_verified_at = ?
             WHERE id = ? AND domain_verified_at IS NULL`,
            iso(new Date()),
            orgId
          )
          return 'verified'
        } catch (error) {
          if (isUniqueViolation(error)) return 'taken'
          throw error
        }
      }),

    listOrganizations: (userId) =>
      db.run(() =>
        db
          .all<OrganizationRow & { role: OrgRole }>(
            `SELECT o.*, m.role FROM organizations o
             JOIN memberships m ON m.organization_id = o.id
             WHERE m.user_id = ? ORDER BY o.name`,
            userId
          )
          .map((row) => ({ ...toOrganization(row), role: row.role }))
      ),

    // The connection of an organization has its id; its client secret is
    // encrypted.
    configureSso: (orgId, sso) =>
      db.run(() =>
        db.atomic(() => {
          const row = findOrganizationRow(orgId)
          if (!row) return
          const current = toOrganization(row).sso?.connection
          const connection = sso && { ...sso.connection, id: orgId }
          const unchanged =
            current !== undefined &&
            connection !== null &&
            sameConnection(current, connection)
          db.write(
            `UPDATE organizations SET sso_connection = ?, sso_enforced = ?, sso_jit = ?,
               sso_tested_at = CASE WHEN ? THEN sso_tested_at END
             WHERE id = ?`,
            connection
              ? json(
                  connection.protocol === 'oidc'
                    ? {
                        ...connection,
                        clientSecret: cipher.seal(
                          connection.clientSecret,
                          secretContext(orgId)
                        ),
                      }
                    : connection
                )
              : null,
            sso?.enforced ? 1 : 0,
            sso?.jit ? 1 : 0,
            unchanged ? 1 : 0,
            orgId
          )
        })
      ),

    markSsoTested: (orgId) =>
      db.run(() => {
        db.write(
          'UPDATE organizations SET sso_tested_at = ? WHERE id = ? AND sso_connection IS NOT NULL',
          iso(new Date()),
          orgId
        )
      }),

    findRole: (orgId, userId) =>
      db.run(
        () =>
          db.get<{ role: OrgRole }>(
            'SELECT role FROM memberships WHERE organization_id = ? AND user_id = ?',
            orgId,
            userId
          )?.role
      ),

    addMember: (orgId, userId, role) =>
      db.run(() => {
        insertMembership(orgId, userId, role)
      }),

    createInvitation: (input) =>
      db.run(() =>
        db.atomic(() => {
          const email = normalizeEmail(input.email)
          db.write(
            `DELETE FROM invitations
             WHERE organization_id = ? AND email = ? AND accepted_at IS NULL`,
            input.orgId,
            email
          )
          db.write(
            `INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            randomUUID(),
            input.orgId,
            email,
            input.role,
            input.tokenHash,
            input.invitedBy,
            iso(new Date()),
            iso(input.expiresAt)
          )
        })
      ),

    // Of two parallel uses of a token, one updates the row.
    acceptInvitation: (tokenHash, user) =>
      db.run(() =>
        db.atomic(() => {
          const invitation = db.get<{
            organization_id: string
            role: OrgRole
          }>(
            `UPDATE invitations SET accepted_at = ?
             WHERE token_hash = ? AND email = ? AND accepted_at IS NULL AND expires_at > ?
             RETURNING organization_id, role`,
            iso(new Date()),
            tokenHash,
            normalizeEmail(user.email),
            iso(new Date())
          )
          if (!invitation) return undefined
          insertMembership(invitation.organization_id, user.id, invitation.role)
          return { orgId: invitation.organization_id, role: invitation.role }
        })
      ),

    listProjects: (orgId) =>
      db.run(() =>
        db
          .all<ProjectRow>(
            'SELECT * FROM projects WHERE organization_id = ? ORDER BY created_at, rowid',
            orgId
          )
          .map(toProject)
      ),

    createProject: (orgId, name, userId) =>
      db.run(() => {
        const id = randomUUID()
        db.write(
          `INSERT INTO projects (id, organization_id, name, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          id,
          orgId,
          name,
          userId,
          iso(new Date())
        )
        const row = db.get<ProjectRow>(
          'SELECT * FROM projects WHERE id = ?',
          id
        )
        if (!row) throw new Error('projects: the row just inserted is missing.')
        return toProject(row)
      }),

    deleteProject: (orgId, projectId) =>
      db.run(
        () =>
          db.write(
            'DELETE FROM projects WHERE id = ? AND organization_id = ?',
            projectId,
            orgId
          ) === 1
      ),

    listAuditEvents: (limit) =>
      db.run(() =>
        db
          .all<{
            type: string
            user_id: string | null
            session_id: string | null
            occurred_at: string
            data: string
          }>('SELECT * FROM audit_events ORDER BY id DESC LIMIT ?', limit)
          .map((row): AuditEvent => ({
            ...(JSON.parse(row.data) as Record<string, unknown>),
            type: row.type,
            userId: row.user_id,
            sessionId: row.session_id,
            occurredAt: row.occurred_at,
          }))
      ),
  }
}
