import {
  createFakeOidcProvider,
  type FakeOidcAuthorizeInput,
} from '@dotpress/auth/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgSso } from '../src/db/tenants.ts'
import {
  APP_URL,
  cookieHeader,
  pkcePair,
  startApp,
  type TestApi,
} from './support.ts'
import { createFakeSamlIdp } from './support/fake-saml-idp.ts'

// Enterprise SSO per organization: Acme logs in with its OpenID Connect
// IdP, Globex with its SAML IdP. The fake IdPs play the users.
let api: TestApi
const HOME = `${APP_URL}/home`
const idp = createFakeOidcProvider({
  issuer: 'https://idp.acme.com',
  clientSecret: 'acme-secret',
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
  api = await startApp({ ssoFetch: idp.fetch })
})

afterEach(async () => {
  await api.close()
  vi.useRealTimers()
})

const acmeSso = (settings: { enforced: boolean; jit: boolean }): OrgSso => ({
  connection: {
    id: 'acme',
    protocol: 'oidc',
    issuer: idp.issuer,
    clientId: 'acme-client',
    clientSecret: 'acme-secret',
    enabled: true,
  },
  ...settings,
})

/** Acme, owned by Ada, with the acme.com domain and its OIDC connection. */
const setupAcme = async (settings: { enforced: boolean; jit: boolean }) => {
  const ownerId = await api.createUser('ada@acme.com')
  await api.createOrganization(
    { id: 'acme', domain: 'acme.com', ownerId },
    acmeSso(settings)
  )
  return ownerId
}

/** An SSO login with the Acme IdP; `query` adds parameters to the start. */
const acmeLogin = async (consent: FakeOidcAuthorizeInput, query = '') => {
  const started = await api.request(
    `/auth/sso/acme/start?redirectTo=${encodeURIComponent(HOME)}${query}`,
    { redirect: 'manual' }
  )
  expect(started.status).toBe(302)
  const parameters = idp.authorize(started.headers.get('location')!, consent)
  const callback = await api.request(
    `/auth/sso/acme/oidc/callback?${parameters}`,
    { redirect: 'manual', headers: { cookie: cookieHeader(started) } }
  )
  return { callback, redirect: new URL(callback.headers.get('location')!) }
}

describe('OpenID Connect', () => {
  it('provisions a new member just in time', async () => {
    await setupAcme({ enforced: false, jit: true })
    const { verifier, challenge } = pkcePair()

    const { redirect } = await acmeLogin(
      { subject: 'idp-grace', email: 'grace@acme.com', name: 'Grace' },
      `&mode=body&codeChallenge=${challenge}`
    )
    const tokens = await api.post('/auth/token', {
      code: redirect.searchParams.get('code'),
      codeVerifier: verifier,
    })
    expect(tokens.body.status).toBe('authenticated')

    // A member of Acme, without password, who sees its projects.
    const orgs = await api.get('/orgs', tokens.body.accessToken)
    expect(orgs.body).toMatchObject([{ id: 'acme', role: 'member' }])
    expect(
      api.db.get(
        "SELECT name, password_hash, email_verified FROM users WHERE email = 'grace@acme.com'"
      )
    ).toEqual({ name: 'Grace', password_hash: null, email_verified: 1 })
    expect(
      api.db.get("SELECT data FROM audit_events WHERE type = 'user.signed_up'")
    ).toEqual({ data: expect.stringContaining('"provider":"sso:acme"') })
  })

  it('refuses a new member when the organization disallows provisioning', async () => {
    await setupAcme({ enforced: false, jit: false })

    const { redirect } = await acmeLogin({
      subject: 'idp-mallory',
      email: 'mallory@acme.com',
    })
    expect(redirect.origin).toBe(APP_URL)
    expect(redirect.searchParams.get('error')).toBe('SSO_REJECTED')
    expect(
      await api.tenants.findUserByEmail('mallory@acme.com')
    ).toBeUndefined()
  })

  it('refuses an address outside the domain of the organization', async () => {
    await setupAcme({ enforced: false, jit: true })

    const { redirect } = await acmeLogin({
      subject: 'idp-eve',
      email: 'eve@evil.example',
    })
    expect(redirect.searchParams.get('error')).toBe('SSO_REJECTED')
  })

  it('refuses an address the IdP did not verify', async () => {
    await setupAcme({ enforced: false, jit: true })

    const { redirect } = await acmeLogin({
      subject: 'idp-grace',
      email: 'grace@acme.com',
      emailVerified: false,
    })
    expect(redirect.searchParams.get('error')).toBe('SSO_REJECTED')
    expect(await api.tenants.findUserByEmail('grace@acme.com')).toBeUndefined()
  })

  it('refuses every login while the domain is unproven', async () => {
    const ownerId = await api.createUser('ada@acme.com')
    await api.createOrganization(
      { id: 'acme', domain: 'acme.com', ownerId, domainVerified: false },
      acmeSso({ enforced: false, jit: true })
    )

    const { redirect } = await acmeLogin({
      subject: 'idp-grace',
      email: 'grace@acme.com',
    })
    expect(redirect.searchParams.get('error')).toBe('SSO_REJECTED')
    expect(
      (await api.post('/auth/sso/discover', { email: 'grace@acme.com' })).body
    ).toEqual({ connectionId: null })
  })

  it('claims an unverified account of the domain for the IdP user', async () => {
    await setupAcme({ enforced: false, jit: true })
    // An account someone opened for Grace's address, never verified.
    const { id } = await api.tenants.createUser({
      email: 'grace@acme.com',
      passwordHash: 'hash chosen by someone else',
      emailVerified: false,
    })

    const { redirect } = await acmeLogin({
      subject: 'idp-grace',
      email: 'grace@acme.com',
    })
    expect(redirect.searchParams.get('error')).toBeNull()
    expect(await api.tenants.findRole('acme', id)).toBe('member')
    // The IdP proved the address: what was set before is gone.
    expect(await api.tenants.findUserById(id)).toMatchObject({
      email_verified: 1,
      password_hash: null,
    })
  })

  it('trusts the addresses of an IdP without email_verified when told to', async () => {
    const ownerId = await api.createUser('ada@acme.com')
    const sso = acmeSso({ enforced: false, jit: true })
    await api.createOrganization(
      { id: 'acme', domain: 'acme.com', ownerId },
      { ...sso, connection: { ...sso.connection, trustEmail: true } }
    )
    const withoutClaim = {
      subject: 'idp-grace',
      email: 'grace@acme.com',
      claims: { email_verified: undefined },
    }

    const { redirect } = await acmeLogin(withoutClaim)
    expect(redirect.searchParams.get('error')).toBeNull()
    expect(await api.tenants.findUserByEmail('grace@acme.com')).toMatchObject({
      email_verified: 1,
    })
    // An explicit `false` still refuses.
    const refused = await acmeLogin({
      subject: 'idp-bob',
      email: 'bob@acme.com',
      emailVerified: false,
    })
    expect(refused.redirect.searchParams.get('error')).toBe('SSO_REJECTED')
  })

  it('refuses an IdP without email_verified by default', async () => {
    await setupAcme({ enforced: false, jit: true })
    const { redirect } = await acmeLogin({
      subject: 'idp-grace',
      email: 'grace@acme.com',
      claims: { email_verified: undefined },
    })
    expect(redirect.searchParams.get('error')).toBe('SSO_REJECTED')
  })

  it('logs a member in with the cookies', async () => {
    await setupAcme({ enforced: false, jit: false })

    const { callback, redirect } = await acmeLogin({
      subject: 'idp-ada',
      email: 'ada@acme.com',
    })
    expect(redirect.href).toBe(HOME)
    const me = await api.request('/auth/me', {
      headers: {
        cookie: cookieHeader(callback),
        'sec-fetch-site': 'same-origin',
      },
    })
    expect(await me.json()).toMatchObject({ email: 'ada@acme.com' })
  })
})

describe('enforcement', () => {
  it('routes the domain to its IdP, and refuses the password', async () => {
    await setupAcme({ enforced: true, jit: true })

    const discovered = await api.post('/auth/sso/discover', {
      email: 'Ada@Acme.com',
    })
    expect(discovered.body).toEqual({ connectionId: 'acme', enforced: true })

    const login = await api.login('ada@acme.com')
    expect(login.res.status).toBe(403)
    expect(login.body).toMatchObject({
      error: 'SSO_REQUIRED',
      data: { connectionId: 'acme' },
    })
    const magicLink = await api.post('/auth/magic-link', {
      email: 'ada@acme.com',
    })
    expect(magicLink.body.error).toBe('SSO_REQUIRED')

    // Other domains keep their password.
    expect(
      (await api.post('/auth/sso/discover', { email: 'bob@example.com' })).body
    ).toEqual({ connectionId: null })
  })
})

describe('SAML', () => {
  /** Globex, owned by Ada, with its SAML IdP. */
  const setupGlobex = async (connection: { trustEmail: boolean }) => {
    const saml = createFakeSamlIdp()
    const ownerId = await api.createUser('ada@globex.com')
    await api.createOrganization(
      { id: 'globex', domain: 'globex.com', ownerId },
      {
        connection: {
          id: 'globex',
          protocol: 'saml',
          idpEntityId: saml.entityId,
          idpSsoUrl: saml.ssoUrl,
          idpCertificates: [saml.certificate],
          trustEmail: connection.trustEmail,
          enabled: true,
        },
        enforced: false,
        jit: true,
      }
    )
    return saml
  }

  it('logs in with a signed assertion, once', async () => {
    // The IdP of Globex verifies the addresses it asserts.
    const saml = await setupGlobex({ trustEmail: true })

    const started = await api.request(
      `/auth/sso/globex/start?redirectTo=${encodeURIComponent(HOME)}`,
      { redirect: 'manual' }
    )
    const response = saml.respond(started.headers.get('location')!, {
      nameId: 'bob',
      email: 'bob@globex.com',
    })
    const acs = () =>
      api.request('/auth/sso/globex/saml/acs', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: cookieHeader(started),
        },
        body: response.toString(),
      })

    const accepted = await acs()
    expect(accepted.status).toBe(303)
    expect(accepted.headers.get('location')).toBe(HOME)
    const me = await api.request('/auth/me', {
      headers: {
        cookie: cookieHeader(accepted),
        'sec-fetch-site': 'same-origin',
      },
    })
    expect(await me.json()).toMatchObject({ email: 'bob@globex.com' })

    // The flow is single use: the response cannot be posted again.
    const replayed = await acs()
    expect(
      new URL(replayed.headers.get('location')!).searchParams.get('error')
    ).toBe('OAUTH_STATE_INVALID')
  })

  it('refuses the addresses of an IdP not trusted for them', async () => {
    const saml = await setupGlobex({ trustEmail: false })
    const started = await api.request(
      `/auth/sso/globex/start?redirectTo=${encodeURIComponent(HOME)}`,
      { redirect: 'manual' }
    )
    const response = saml.respond(started.headers.get('location')!, {
      nameId: 'bob',
      email: 'bob@globex.com',
    })
    const acs = await api.request('/auth/sso/globex/saml/acs', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(started),
      },
      body: response.toString(),
    })
    expect(
      new URL(acs.headers.get('location')!).searchParams.get('error')
    ).toBe('SSO_REJECTED')
    expect(await api.tenants.findUserByEmail('bob@globex.com')).toBeUndefined()
  })

  it('publishes the metadata of the service provider', async () => {
    const saml = createFakeSamlIdp()
    const ownerId = await api.createUser('ada@globex.com')
    await api.createOrganization(
      { id: 'globex', domain: 'globex.com', ownerId },
      {
        connection: {
          id: 'globex',
          protocol: 'saml',
          idpEntityId: saml.entityId,
          idpSsoUrl: saml.ssoUrl,
          idpCertificates: [saml.certificate],
          enabled: true,
        },
        enforced: false,
        jit: false,
      }
    )

    const metadata = await api.request('/auth/sso/globex/saml/metadata')
    const xml = await metadata.text()
    expect(xml).toContain(
      'entityID="https://api.example.com/auth/sso/globex/saml/metadata"'
    )
    expect(xml).toContain('https://api.example.com/auth/sso/globex/saml/acs')
  })
})
