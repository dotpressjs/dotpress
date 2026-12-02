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
  /**
   * The fetch of the requests to the OpenID Connect IdPs: `createSafeFetch()`,
   * since their URLs come from the owners; the tests give a fake IdP.
   */
  fetch: typeof fetch
}

/**
 * Enterprise SSO per organization: each organization may have one
 * connection, OpenID Connect or SAML, whose id is the id of the
 * organization. Its owners set it with `PUT /orgs/:orgId/sso`, once they
 * proved the domain of the organization.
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
    fetch,

    // Loaded at each login: an edit of the owners applies at once.
    findConnection: async (connectionId) =>
      (await tenants.findOrganization(connectionId))?.sso?.connection,

    // The login page asks the connection of an address before asking a
    // password. With `enforced`, the domain has no other way in. Only a
    // proven domain routes its addresses.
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
      // The IdP of an organization speaks for the domain it proved only.
      if (!org.domain || !org.domainVerifiedAt) {
        throw ssoRejected('DOMAIN_NOT_VERIFIED')
      }
      // A login of an owner proves the connection works: the owners may
      // then enforce it (`PUT /orgs/:orgId/sso`).
      const member = async (userId: string) => {
        if ((await tenants.findRole(org.id, userId)) === 'owner') {
          await tenants.markSsoTested(org.id)
        }
        return { userId }
      }
      if (existingUserId && (await tenants.findRole(org.id, existingUserId))) {
        return member(existingUserId)
      }

      // An IdP vouches for the addresses of its own domain only, that it
      // verified: `email_verified` of OpenID Connect (or, when the IdP
      // sends no such claim, the `trustEmail` of the connection), the
      // `trustEmail` of a SAML connection.
      const { email } = profile
      if (!email || domainOf(email) !== org.domain) {
        throw ssoRejected('FOREIGN_DOMAIN')
      }
      if (!profile.emailVerified) throw ssoRejected('EMAIL_NOT_VERIFIED')
      const account = existingUserId
        ? await tenants.findUserById(existingUserId)
        : await tenants.findUserByEmail(email)
      if (account && (await tenants.findRole(org.id, account.id))) {
        return member(account.id)
      }
      if (!org.sso?.jit) throw ssoRejected('NOT_A_MEMBER')
      if (account) {
        // An account that never proved its address may have been opened by
        // someone else: the IdP proves the address, so `@dotpress/auth`
        // claims the account at this login and removes what was set before
        // (password, sessions, passkeys, linked accounts, second factors).
        await tenants.addMember(org.id, account.id, 'member')
        return { userId: account.id }
      }
      const created = await tenants.createMember(org.id, {
        email,
        passwordHash: null,
        emailVerified: true,
        name: profile.name ?? null,
      })
      return { userId: created.id, created: true }
    },
  })
