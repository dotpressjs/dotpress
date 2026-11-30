import { createFakeOidcProvider, generateTotp } from '@dotpress/auth/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createClientIpResolver } from '../src/client-ip.ts'
import { createSafeFetch, type SafeFetchOptions } from '../src/safe-fetch.ts'
import { createSecretCipher } from '../src/secret-cipher.ts'
import {
  APP_URL,
  cookieHeader,
  messageTo,
  pkcePair,
  startApp,
  type TestApi,
} from './support.ts'

// Regressions of the security review of the example: each test fails on
// the vulnerable code.
let api: TestApi
const HOME = `${APP_URL}/home`
const idp = createFakeOidcProvider({
  issuer: 'https://idp.attacker.example',
  clientSecret: 'attacker-secret',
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

const later = (seconds: number) =>
  vi.setSystemTime(new Date(Date.now() + seconds * 1000))

const oidcConnection = (id: string, clientId = 'attacker-client') => ({
  id,
  protocol: 'oidc' as const,
  issuer: idp.issuer,
  clientId,
  clientSecret: 'attacker-secret',
  enabled: true,
})

/** Starts an SSO login, and plays the IdP consent: the callback answer. */
const ssoCallback = async (orgId: string, email: string, subject: string) => {
  const { verifier, challenge } = pkcePair()
  const started = await api.request(
    `/auth/sso/${orgId}/start?redirectTo=${encodeURIComponent(HOME)}&mode=body&codeChallenge=${challenge}`,
    { redirect: 'manual' }
  )
  expect(started.status).toBe(302)
  const parameters = idp.authorize(started.headers.get('location')!, {
    subject,
    email,
  })
  const callback = await api.request(
    `/auth/sso/${orgId}/oidc/callback?${parameters}`,
    { redirect: 'manual', headers: { cookie: cookieHeader(started) } }
  )
  return { redirect: new URL(callback.headers.get('location')!), verifier }
}

/** An SSO login in body mode, through the handoff code. */
const ssoLogin = async (orgId: string, email: string, subject: string) => {
  const { redirect, verifier } = await ssoCallback(orgId, email, subject)
  const error = redirect.searchParams.get('error')
  if (error) return { error }
  const tokens = await api.post('/auth/token', {
    code: redirect.searchParams.get('code'),
    codeVerifier: verifier,
  })
  return { tokens: tokens.body }
}

/** The access token of a session with a second factor (TOTP), just verified. */
const mfaAccessTokenOf = async (email: string) => {
  const first = await api.accessTokenOf(email)
  const factor = await api.post('/auth/mfa/factors', { type: 'totp' }, first)
  await api.post(
    `/auth/mfa/factors/${factor.body.factorId}/confirm`,
    { code: await generateTotp(factor.body.secret) },
    first
  )
  later(60)
  const challenge = await api.login(email)
  expect(challenge.body.status).toBe('mfa_required')
  const verified = await api.post('/auth/mfa/verify', {
    challengeToken: challenge.body.challengeToken,
    method: 'totp',
    code: await generateTotp(factor.body.secret),
  })
  return verified.body.accessToken
}

describe('H3: an organization speaks for a domain it proved only', () => {
  it('refuses the domains of public mailbox providers', async () => {
    await api.createUser('victim@gmail.com')
    await api.createUser('eve@gmail.com')
    const token = await mfaAccessTokenOf('eve@gmail.com')

    const org = await api.post(
      '/orgs',
      { id: 'evil-corp', name: 'Evil', domain: 'gmail.com' },
      token
    )
    expect(org.res.status).toBe(403)
    expect(org.body.error).toBe('PUBLIC_EMAIL_DOMAIN')
  })

  it('refuses an SSO connection for an unproven domain', async () => {
    await api.createUser('victim@victim.example')
    await api.createUser('eve@evil.example')
    const token = await mfaAccessTokenOf('eve@evil.example')

    // Claiming the domain of another is possible, and proves nothing.
    const org = await api.post(
      '/orgs',
      { id: 'evil-corp', name: 'Evil', domain: 'victim.example' },
      token
    )
    expect(org.res.status).toBe(201)
    expect(org.body.domainVerified).toBe(false)
    const sso = await api.call(
      'PUT',
      '/orgs/evil-corp/sso',
      {
        connection: {
          protocol: 'oidc',
          issuer: idp.issuer,
          clientId: 'attacker-client',
          clientSecret: 'attacker-secret',
        },
        enforced: false,
        jit: true,
      },
      token
    )
    expect(sso.res.status).toBe(403)
    expect(sso.body.error).toBe('DOMAIN_NOT_VERIFIED')
    expect(
      (await api.post('/auth/sso/discover', { email: 'victim@victim.example' }))
        .body
    ).toEqual({ connectionId: null })
  })

  it('an unproven domain neither takes over nor locks out its accounts', async () => {
    const victimId = await api.createUser('victim@gmail.com')
    const eveId = await api.createUser('eve@gmail.com')
    // Stored without the routes: the store does not check the domain.
    await api.createOrganization(
      {
        id: 'evil-corp',
        domain: 'gmail.com',
        ownerId: eveId,
        domainVerified: false,
      },
      { connection: oidcConnection('evil-corp'), enforced: true, jit: true }
    )

    const victim = await api.login('victim@gmail.com')
    expect(victim.res.status).toBe(200)
    expect(victim.body.status).toBe('authenticated')

    const login = await ssoLogin(
      'evil-corp',
      'victim@gmail.com',
      'made-up-subject'
    )
    expect(login.error).toBe('SSO_REJECTED')
    expect(await api.tenants.findRole('evil-corp', victimId)).toBeUndefined()
  })
})

describe('SSO configuration', () => {
  /** Acme, its domain proven, owned by Ada who has a second factor. */
  const setupAcme = async () => {
    const adaId = await api.createUser('ada@acme.com')
    await api.createOrganization({
      id: 'acme',
      domain: 'acme.com',
      ownerId: adaId,
    })
    return mfaAccessTokenOf('ada@acme.com')
  }

  const configure = (
    token: string,
    connection: Record<string, unknown>,
    enforced = false
  ) =>
    api.call(
      'PUT',
      '/orgs/acme/sso',
      { connection, enforced, jit: true },
      token
    )

  const oidc = (clientId = 'acme-client') => ({
    protocol: 'oidc',
    issuer: idp.issuer,
    clientId,
    clientSecret: 'attacker-secret',
  })

  it('validates the connection before storing it', async () => {
    const token = await setupAcme()

    const scopes = await configure(token, { ...oidc(), scopes: ['email'] })
    expect(scopes.res.status).toBe(400)
    expect(scopes.body.error).toBe('INVALID_SSO_CONNECTION')

    const certificate = await configure(token, {
      protocol: 'saml',
      idpEntityId: 'https://idp.acme.com',
      idpSsoUrl: 'https://idp.acme.com/sso',
      idpCertificates: ['not a certificate'],
      trustEmail: true,
    })
    expect(certificate.res.status).toBe(400)
    expect(certificate.body.error).toBe('INVALID_SSO_CONNECTION')
    expect((await api.tenants.findOrganization('acme'))?.sso).toBeUndefined()
  })

  it('enforces a connection once an owner logged in with it', async () => {
    const token = await setupAcme()

    const untested = await configure(token, oidc(), true)
    expect(untested.res.status).toBe(409)
    expect(untested.body.error).toBe('SSO_NOT_TESTED')

    expect((await configure(token, oidc())).body.sso).toMatchObject({
      enforced: false,
      tested: false,
    })
    // Ada logs in with the IdP (her second factor follows).
    await ssoCallback('acme', 'ada@acme.com', 'idp-ada')
    expect((await api.tenants.findOrganization('acme'))?.ssoTestedAt).not.toBe(
      null
    )

    const enforced = await configure(token, oidc(), true)
    expect(enforced.res.status).toBe(200)
    expect(enforced.body.sso).toMatchObject({ enforced: true, tested: true })

    // Another connection is untested again.
    const changed = await configure(token, oidc('other-client'), true)
    expect(changed.body.error).toBe('SSO_NOT_TESTED')
  })

  it('encrypts the client secret, bound to its organization', async () => {
    const token = await setupAcme()
    expect((await configure(token, oidc())).res.status).toBe(200)

    const row = api.db.get<{ sso_connection: string }>(
      "SELECT sso_connection FROM organizations WHERE id = 'acme'"
    )
    expect(row?.sso_connection).not.toContain('attacker-secret')
    const org = await api.tenants.findOrganization('acme')
    expect(org?.sso?.connection).toMatchObject({
      clientSecret: 'attacker-secret',
    })

    // Copied to another organization, it does not open.
    const cipher = createSecretCipher([
      { id: 'test', key: Buffer.alloc(32, 7).toString('base64') },
    ])
    const sealed = cipher.seal('secret', 'sso-client-secret:acme')
    expect(cipher.open(sealed, 'sso-client-secret:acme')).toBe('secret')
    expect(() => cipher.open(sealed, 'sso-client-secret:globex')).toThrow()
  })
})

describe('H1: pre-hijack of an account by sign-up', () => {
  it('the magic link of the victim drops the password of the attacker', async () => {
    const signUp = await api.post('/auth/sign-up', {
      email: 'victim@example.org',
      password: 'attacker chosen passphrase',
    })
    expect(signUp.body.status).toBe('verification_sent')

    const { verifier, challenge } = pkcePair()
    await api.post('/auth/magic-link', {
      email: 'victim@example.org',
      codeChallenge: challenge,
    })
    const { token } = await messageTo(
      api.outbox,
      'magic_link',
      'victim@example.org'
    )
    const verified = await api.post('/auth/magic-link/verify', {
      token,
      codeVerifier: verifier,
    })
    expect(verified.body.status).toBe('authenticated')

    const after = await api.post('/auth/login', {
      username: 'victim@example.org',
      password: 'attacker chosen passphrase',
    })
    expect(after.res.status).toBe(401)
    expect(after.body.error).toBe('INVALID_LOGIN')
  })
})

describe('H2: SSO enforcement', () => {
  it('a member of an enforced organization cannot move to another address', async () => {
    const ownerId = await api.createUser('ada@acme.com')
    await api.createOrganization(
      { id: 'acme', domain: 'acme.com', ownerId },
      { connection: oidcConnection('acme'), enforced: true, jit: true }
    )
    const grace = await ssoLogin('acme', 'grace@acme.com', 'idp-grace')
    expect(grace.tokens?.status).toBe('authenticated')

    const change = await api.post(
      '/auth/email/change',
      { newEmail: 'grace@personal.example' },
      grace.tokens?.accessToken
    )
    expect(change.res.status).toBe(403)
    expect(change.body.error).toBe('SSO_REQUIRED')
  })
})

describe('M9: invitations', () => {
  it('answers the same for a registered and an unknown address', async () => {
    const ownerId = await api.createUser('owner@example.org')
    await api.createUser('registered@example.org')
    await api.createOrganization({ id: 'probe', ownerId })
    const token = await api.accessTokenOf('owner@example.org')

    const known = await api.post(
      '/orgs/probe/invitations',
      { email: 'registered@example.org' },
      token
    )
    const unknown = await api.post(
      '/orgs/probe/invitations',
      { email: 'nobody@example.org' },
      token
    )
    expect(known.res.status).toBe(202)
    expect(unknown.res.status).toBe(202)
    expect(known.body).toEqual(unknown.body)
    // Nobody joins without accepting.
    const registered = await api.tenants.findUserByEmail(
      'registered@example.org'
    )
    expect(await api.tenants.findRole('probe', registered!.id)).toBeUndefined()
  })
})

describe('impersonation', () => {
  it('records the request that started it', async () => {
    await api.createUser('root@example.com', { role: 'admin' })
    const adaId = await api.createUser('ada@acme.com')
    const admin = await api.accessTokenOf('root@example.com')

    const started = await api.request('/admin/impersonate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${admin}`,
        'user-agent': 'support-console',
      },
      body: JSON.stringify({ userId: adaId }),
    })
    expect(started.status).toBe(200)
    expect(
      api.db.get('SELECT user_agent FROM sessions WHERE actor_id IS NOT NULL')
    ).toEqual({ user_agent: 'support-console' })
  })
})

describe('browsers', () => {
  it('allows the front-end origin, with the cookies', async () => {
    const preflight = await api.request('/auth/login', {
      method: 'OPTIONS',
      headers: {
        origin: APP_URL,
        'access-control-request-method': 'POST',
      },
    })
    expect(preflight.headers.get('access-control-allow-origin')).toBe(APP_URL)
    expect(preflight.headers.get('access-control-allow-credentials')).toBe(
      'true'
    )

    await api.createUser('ada@acme.com')
    const login = (origin: string) =>
      api.request('/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
          'sec-fetch-site': 'cross-site',
        },
        body: JSON.stringify({
          username: 'ada@acme.com',
          password: 'correct horse battery staple',
          mode: 'cookie',
        }),
      })
    expect((await login(APP_URL)).status).toBe(200)
    // Login CSRF: another site cannot log the browser in.
    const forged = await login('https://evil.example')
    expect(forged.status).toBe(403)
  })
})

describe('Controls on the SQLite provider', () => {
  it('a magic link is redeemed once under parallel use', async () => {
    await api.createUser('ada@acme.com')
    await api.post('/auth/magic-link', { email: 'ada@acme.com' })
    const { token } = await messageTo(api.outbox, 'magic_link', 'ada@acme.com')
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        api.post('/auth/magic-link/verify', { token })
      )
    )
    expect(
      results.filter((r) => r.body.status === 'authenticated')
    ).toHaveLength(1)
  })

  it('a password reset link is redeemed once under parallel use', async () => {
    await api.createUser('ada@acme.com')
    await api.post('/auth/password/forgot', { email: 'ada@acme.com' })
    const { token } = await messageTo(
      api.outbox,
      'password_reset',
      'ada@acme.com'
    )
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        api.post('/auth/password/reset', {
          token,
          password: `a new long passphrase ${i}`,
        })
      )
    )
    expect(results.filter((r) => r.res.status === 200)).toHaveLength(1)
  })

  it('a recovery code is redeemed once under parallel use', async () => {
    await api.createUser('ada@acme.com')
    const first = await api.accessTokenOf('ada@acme.com')
    const factor = await api.post('/auth/mfa/factors', { type: 'totp' }, first)
    const confirmed = await api.post(
      `/auth/mfa/factors/${factor.body.factorId}/confirm`,
      { code: await generateTotp(factor.body.secret) },
      first
    )
    const code = confirmed.body.recoveryCodes[0]!
    const challenges = await Promise.all(
      Array.from({ length: 4 }, () => api.login('ada@acme.com'))
    )
    const results = await Promise.all(
      challenges.map((c) =>
        api.post('/auth/mfa/verify', {
          challengeToken: c.body.challengeToken,
          method: 'recovery_code',
          code,
        })
      )
    )
    expect(
      results.filter((r) => r.body.status === 'authenticated')
    ).toHaveLength(1)
  })

  it('checks 5 codes at most of a challenge under parallel guesses', async () => {
    await api.createUser('ada@acme.com')
    const first = await api.accessTokenOf('ada@acme.com')
    const factor = await api.post('/auth/mfa/factors', { type: 'totp' }, first)
    await api.post(
      `/auth/mfa/factors/${factor.body.factorId}/confirm`,
      { code: await generateTotp(factor.body.secret) },
      first
    )
    const challenge = await api.login('ada@acme.com')
    const guesses = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        api.post('/auth/mfa/verify', {
          challengeToken: challenge.body.challengeToken,
          method: 'totp',
          code: String(100000 + i),
        })
      )
    )
    const checked = guesses.filter((g) => g.body.error === 'INVALID_CODE')
    expect(checked.length).toBeLessThanOrEqual(5)
    expect(
      guesses
        .filter((g) => g.body.error !== 'INVALID_CODE')
        .map((g) => g.body.error)
    ).toEqual(Array(9 - checked.length).fill('INVALID_MFA_CHALLENGE'))
  })
})

describe('M3: the fetch of the IdPs of the tenants', () => {
  const okFetch = vi.fn<typeof fetch>(async () =>
    Response.json({ issuer: 'https://idp.example.com' })
  )
  const safeFetch = (options: SafeFetchOptions = {}) =>
    createSafeFetch({
      resolve: async () => [{ address: '93.184.215.14' }],
      fetch: okFetch,
      ...options,
    })

  it('reaches a public https host, without following redirects', async () => {
    const response = await safeFetch()('https://idp.example.com/.well-known')
    expect(await response.json()).toEqual({ issuer: 'https://idp.example.com' })
    expect(okFetch).toHaveBeenLastCalledWith(
      'https://idp.example.com/.well-known',
      expect.objectContaining({
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      })
    )

    const redirecting = safeFetch({
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/' },
        }),
    })
    await expect(redirecting('https://idp.example.com/')).rejects.toThrow(
      'redirect'
    )
  })

  it('refuses http, and the hosts of private networks', async () => {
    await expect(safeFetch()('http://idp.example.com/')).rejects.toThrow(
      'https'
    )
    for (const url of [
      'https://169.254.169.254/latest/meta-data',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://[::ffff:10.0.0.1]/',
      'https://[fd00::1]/',
    ]) {
      await expect(safeFetch()(url), url).rejects.toThrow('not a public host')
    }
    for (const addresses of [
      [{ address: '10.1.2.3' }],
      [{ address: '93.184.215.14' }, { address: '192.168.1.1' }],
      [{ address: 'fe80::1' }],
      [],
    ]) {
      const resolving = safeFetch({ resolve: async () => addresses })
      await expect(resolving('https://internal.example/')).rejects.toThrow(
        'not a public host'
      )
    }
  })

  it('reads a limited body', async () => {
    const large = safeFetch({
      maxBytes: 10,
      fetch: async () => new Response('x'.repeat(11)),
    })
    await expect(large('https://idp.example.com/')).rejects.toThrow('too large')
  })
})

describe('M6: the client address behind the proxies', () => {
  const resolve = createClientIpResolver(['10.0.0.0/8', '::1'])

  it('reads X-Forwarded-For from a trusted proxy only', () => {
    expect(resolve('203.0.113.7', '1.2.3.4')).toBe('203.0.113.7')
    expect(resolve('10.0.0.2', '1.2.3.4, 203.0.113.7')).toBe('203.0.113.7')
    // A chain of proxies; the first entry is the client's word.
    expect(resolve('::1', 'forged, 203.0.113.7, 10.0.0.3')).toBe('203.0.113.7')
    expect(resolve('::ffff:10.0.0.2', '203.0.113.7')).toBe('203.0.113.7')
    // A malformed entry: the nearest trusted proxy.
    expect(resolve('10.0.0.2', 'forged, 10.0.0.3')).toBe('10.0.0.3')
    expect(resolve('10.0.0.2', undefined)).toBe('10.0.0.2')
  })

  it('refuses an invalid TRUSTED_PROXIES entry', () => {
    expect(() => createClientIpResolver(['proxy.internal'])).toThrow(
      'TRUSTED_PROXIES'
    )
  })
})
