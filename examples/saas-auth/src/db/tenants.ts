import { randomUUID } from 'node:crypto'
import type { SsoConnection } from '@dotpress/auth'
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
  sso: OrgSso | undefined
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
  sso_connection: string | null
  sso_enforced: number
  sso_jit: number
  created_at: string
}

interface ProjectRow {
  id: string
  organization_id: string
  name: string
  created_by: string | null
  created_at: string
}

const toOrganization = (row: OrganizationRow): Organization => ({
  id: row.id,
  name: row.name,
  domain: row.domain,
  sso: row.sso_connection
    ? {
        connection: JSON.parse(row.sso_connection) as SsoConnection,
        enforced: row.sso_enforced === 1,
        jit: row.sso_jit === 1,
      }
    : undefined,
  createdAt: row.created_at,
})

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

/** The domain of an address, lowercase. */
export const domainOf = (email: string) =>
  normalizeEmail(email).split('@').at(-1) ?? ''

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
  /**
   * Just-in-time provisioning of an SSO login: the account and its
   * membership, together.
   */
  createMember(orgId: string, input: NewUser): Promise<{ id: string }>
  /** Creates an organization owned by its creator; 'taken' for an id or domain in use. */
  createOrganization(input: {
    id: string
    name: string
    domain: string | null
    ownerId: string
  }): Promise<Organization | 'taken'>
  findOrganization(id: string): Promise<Organization | undefined>
  findOrganizationByDomain(domain: string): Promise<Organization | undefined>
  /** The organizations of a user, with the role of the user. */
  listOrganizations(
    userId: string
  ): Promise<(Organization & { role: OrgRole })[]>
  /** Sets the SSO connection of an organization, or removes it with null. */
  configureSso(orgId: string, sso: OrgSso | null): Promise<void>
  /** The role of a user in an organization, or undefined for a non-member. */
  findRole(orgId: string, userId: string): Promise<OrgRole | undefined>
  addMember(orgId: string, userId: string, role: OrgRole): Promise<void>
  listProjects(orgId: string): Promise<Project[]>
  createProject(orgId: string, name: string, userId: string): Promise<Project>
  /** Deletes a project of the organization: false for another one's. */
  deleteProject(orgId: string, projectId: string): Promise<boolean>
  /** The last events of the audit log, newest first. */
  listAuditEvents(limit: number): Promise<AuditEvent[]>
}

/**
 * The tables of the app: users (beside the auth flows), organizations,
 * memberships and projects. Every read and write goes through `db.run()`,
 * like the data provider.
 */
export const createTenantStore = (db: Database): TenantStore => {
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
              'INSERT INTO organizations (id, name, domain, created_at) VALUES (?, ?, ?, ?)',
              input.id,
              input.name,
              input.domain,
              iso(new Date())
            )
            insertMembership(input.id, input.ownerId, 'owner')
            const row = db.get<OrganizationRow>(
              'SELECT * FROM organizations WHERE id = ?',
              input.id
            )
            if (!row)
              throw new Error(
                'organizations: the row just inserted is missing.'
              )
            return toOrganization(row)
          })
        } catch (error) {
          if (isUniqueViolation(error)) return 'taken'
          throw error
        }
      }),

    findOrganization: (id) =>
      db.run(() => {
        const row = db.get<OrganizationRow>(
          'SELECT * FROM organizations WHERE id = ?',
          id
        )
        return row && toOrganization(row)
      }),

    findOrganizationByDomain: (domain) =>
      db.run(() => {
        const row = db.get<OrganizationRow>(
          'SELECT * FROM organizations WHERE domain = ?',
          domain.toLowerCase()
        )
        return row && toOrganization(row)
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

    // The connection of an organization has its id.
    configureSso: (orgId, sso) =>
      db.run(() => {
        db.write(
          `UPDATE organizations SET sso_connection = ?, sso_enforced = ?, sso_jit = ?
           WHERE id = ?`,
          sso ? json({ ...sso.connection, id: orgId }) : null,
          sso?.enforced ? 1 : 0,
          sso?.jit ? 1 : 0,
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
