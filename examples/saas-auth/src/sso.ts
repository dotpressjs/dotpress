import { createSamlProtocol } from '@dotpress/auth/saml'
import { createSso, ssoRejected, type SsoFeature } from '@dotpress/auth/sso'
import type { RateLimitStore } from '@dotpress/core'
import { domainOf, type TenantStore } from './db/tenants.ts'

export interface TenantSsoOptions {
  tenants: TenantStore
  /** Public URL of the API: the routes of a connection are under `<apiUrl>/auth/sso/<id>`. */
  apiUrl: string
  /** Remembers the SAML assertions already used, until their end. */
  replayStore: RateLimitStore
  /** The fetch of the requests to the OpenID Connect IdPs: the tests give a fake IdP. */
  fetch?: typeof fetch
}

/**
 * Enterprise SSO per organization: each organization may have one
 * connection, OpenID Connect or SAML, whose id is the id of the
 * organization. Its owners set it with `PUT /orgs/:orgId/sso`.
 */
export const createTenantSso = ({
  tenants,
  apiUrl,
  replayStore,
  fetch,
}: TenantSsoOptions): SsoFeature =>
  createSso({
    baseUrl: `${apiUrl}/auth`,
    protocols: [createSamlProtocol()],
    replayStore,
    ...(fetch && { fetch }),

    // Loaded at each login: an edit of the owners applies at once.
    findConnection: async (connectionId) =>
      (await tenants.findOrganization(connectionId))?.sso?.connection,

    // The login page asks the connection of an address before asking a
    // password. With `enforced`, the domain has no other way in.
    discover: async (email) => {
      const org = await tenants.findOrganizationByDomain(domainOf(email))
      return org?.sso?.connection.enabled
        ? { connectionId: org.id, enforced: org.sso.enforced }
        : undefined
    },

    // Who logs in: a member of the organization, an account of its domain
    // that joins it, or a new account (just-in-time provisioning).
    resolveUser: async ({ connection, profile, existingUserId }) => {
      const org = await tenants.findOrganization(connection.id)
      if (!org) throw ssoRejected('UNKNOWN_ORGANIZATION')
      if (existingUserId && (await tenants.findRole(org.id, existingUserId))) {
        return { userId: existingUserId }
      }
      // An IdP vouches for the addresses of its own domain only.
      if (!profile.email || domainOf(profile.email) !== org.domain) {
        throw ssoRejected('FOREIGN_DOMAIN')
      }
      const userId =
        existingUserId ?? (await tenants.findUserByEmail(profile.email))?.id
      if (userId && (await tenants.findRole(org.id, userId))) {
        return { userId }
      }
      if (!org.sso?.jit) throw ssoRejected('NOT_A_MEMBER')
      if (userId) {
        await tenants.addMember(org.id, userId, 'member')
        return { userId }
      }
      const created = await tenants.createMember(org.id, {
        email: profile.email,
        passwordHash: null,
        emailVerified: true,
        name: profile.name ?? null,
      })
      return { userId: created.id, created: true }
    },
  })
