import {
  createServer,
  request as httpRequest,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { RequestOptions } from 'node:https'
import type { AddressInfo, LookupFunction } from 'node:net'
import { createFakeOidcProvider, generateTotp } from '@dotpress/auth/testing'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createClientIpResolver, rateLimitKeyOf } from '../src/client-ip.ts'
import { unenforceSso } from '../src/db/maintenance.ts'
import {
  createSafeFetch,
  type HttpsRequest,
  type ResolveAddresses,
  type SafeFetchOptions,
} from '../src/safe-fetch.ts'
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

    // Another connection is untested again.
    const changed = await configure(token, oidc('other-client'), true)
    expect(changed.body.error).toBe('SSO_NOT_TESTED')

    const enforced = await configure(token, oidc(), true)
    expect(enforced.res.status).toBe(200)
    expect(enforced.body.sso).toMatchObject({ enforced: true, tested: true })
  })

  it('enforcing it ends the sessions the domain opened another way', async () => {
    const token = await setupAcme()
    await api.createUser('bob@acme.com')
    await api.createUser('carol@example.org')
    const bob = await api.login('bob@acme.com')
    const carol = await api.accessTokenOf('carol@example.org')
    expect((await configure(token, oidc())).res.status).toBe(200)
    await ssoCallback('acme', 'ada@acme.com', 'idp-ada')
    const grace = await ssoLogin('acme', 'grace@acme.com', 'idp-grace')
    expect(grace.tokens?.status).toBe('authenticated')

    expect((await configure(token, oidc(), true)).res.status).toBe(200)

    // The password sessions of the domain end, refresh tokens included.
    expect((await api.get('/auth/me', bob.body.accessToken)).res.status).toBe(
      401
    )
    const refresh = await api.post('/auth/refresh', {
      refreshToken: bob.body.refreshToken,
    })
    expect(refresh.res.status).toBe(401)
    expect((await api.get('/auth/me', token)).res.status).toBe(401)
    // The SSO sessions, and the other domains, go on.
    expect(
      (await api.get('/auth/me', grace.tokens?.accessToken)).res.status
    ).toBe(200)
    expect((await api.get('/auth/me', carol)).res.status).toBe(200)
  })

  it('an undecryptable client secret disables the connection only', async () => {
    const token = await setupAcme()
    await api.createUser('bob@acme.com')
    // Stored without the routes: Ada's session goes on.
    await api.tenants.configureSso('acme', {
      connection: oidcConnection('acme'),
      enforced: true,
      jit: true,
    })
    expect((await api.login('bob@acme.com')).body.error).toBe('SSO_REQUIRED')
    // The key of the client secret is gone.
    api.db.write(
      `UPDATE organizations
       SET sso_connection = json_set(sso_connection, '$.clientSecret', 'v1.gone.aaaa.bbbb.cccc')
       WHERE id = 'acme'`
    )

    const org = await api.tenants.findOrganization('acme')
    expect(org?.sso).toBeUndefined()
    expect(org?.ssoUnavailable).toBe(true)
    expect(
      (await api.post('/auth/sso/discover', { email: 'bob@acme.com' })).body
    ).toEqual({ connectionId: null })
    const started = await api.request(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(HOME)}`,
      { redirect: 'manual' }
    )
    expect(started.status).toBe(404)
    expect((await api.login('bob@acme.com')).body.status).toBe('authenticated')
    expect(
      api.logger.entries.some(
        ({ level, args }) =>
          level === 'error' && String(args[1]).includes('does not open')
      )
    ).toBe(true)

    // Ada lists her organizations, and sets the connection again.
    const listed = await api.get('/orgs', token)
    expect(listed.res.status).toBe(200)
    expect(listed.body).toEqual([
      expect.objectContaining({ id: 'acme', sso: null, ssoUnavailable: true }),
    ])
    const fixed = await configure(token, oidc())
    expect(fixed.body).toMatchObject({ ssoUnavailable: false })
  })

  it('a maintenance command lifts a broken enforcement', async () => {
    const token = await setupAcme()
    expect((await configure(token, oidc())).res.status).toBe(200)
    await ssoCallback('acme', 'ada@acme.com', 'idp-ada')
    expect((await configure(token, oidc(), true)).res.status).toBe(200)
    expect((await api.login('ada@acme.com')).body.error).toBe('SSO_REQUIRED')

    expect(await unenforceSso(api.db, 'acme')).toBe(true)
    expect(await unenforceSso(api.db, 'acme')).toBe(false)
    expect(await unenforceSso(api.db, 'unknown')).toBe(false)
    const login = await api.login('ada@acme.com')
    expect(login.body.status).toBe('mfa_required')
    expect((await api.tenants.findOrganization('acme'))?.sso).toMatchObject({
      enforced: false,
    })
    expect(await api.tenants.listAuditEvents(5)).toContainEqual(
      expect.objectContaining({
        type: 'organization.sso_unenforced',
        orgId: 'acme',
      })
    )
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
  // The IdP of the tests: an http server on loopback, that the fake
  // `request` reaches whatever the address checked; the options it gets
  // are the ones `node:https` would.
  let answer: (res: ServerResponse) => void
  const received: { host?: string; method?: string; body: string }[] = []
  const sent: RequestOptions[] = []
  let server: Server
  let port: number

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      received.push({ host: req.headers.host, method: req.method, body })
      answer(res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  const toTestIdp: HttpsRequest = (url, options, onResponse) => {
    sent.push(options)
    return httpRequest(
      {
        ...options,
        host: '127.0.0.1',
        port,
        path: `${url.pathname}${url.search}`,
      },
      onResponse
    )
  }

  const safeFetch = (options: SafeFetchOptions = {}) =>
    createSafeFetch({
      resolve: async () => [{ address: '93.184.215.14' }],
      request: toTestIdp,
      ...options,
    })

  /** What a `lookup` of `net.connect()` answers, in both of its forms. */
  const lookedUp = (lookup: LookupFunction) =>
    Promise.all(
      [true, false].map(
        (all) =>
          new Promise((resolve, reject) =>
            lookup('idp.example.com', { all }, (error, address) =>
              error ? reject(error) : resolve(address)
            )
          )
      )
    )

  it('connects to the address it checked, the host name kept', async () => {
    answer = (res) =>
      res.end(JSON.stringify({ issuer: 'https://idp.example.com' }))
    // DNS rebinding: a public address for the check, loopback next.
    const resolve = vi
      .fn<ResolveAddresses>()
      .mockResolvedValueOnce([{ address: '93.184.215.14' }])
      .mockResolvedValue([{ address: '127.0.0.1' }])

    const response = await safeFetch({ resolve })(
      'https://idp.example.com/token',
      { method: 'POST', body: new URLSearchParams({ code: 'abc' }) }
    )
    expect(await response.json()).toEqual({ issuer: 'https://idp.example.com' })
    expect(resolve).toHaveBeenCalledOnce()
    expect(received.at(-1)).toEqual({
      host: 'idp.example.com',
      method: 'POST',
      body: 'code=abc',
    })
    const options = sent.at(-1)!
    expect(options.servername).toBe('idp.example.com')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(await lookedUp(options.lookup!)).toEqual([
      [{ address: '93.184.215.14', family: 4 }],
      '93.184.215.14',
    ])
  })

  it('does not follow redirects', async () => {
    answer = (res) =>
      res.writeHead(302, { location: 'http://169.254.169.254/' }).end()
    await expect(safeFetch()('https://idp.example.com/')).rejects.toThrow(
      'redirect'
    )
  })

  it('refuses http, and the hosts of private networks', async () => {
    const count = sent.length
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
    expect(sent).toHaveLength(count)
  })

  it('reads a limited body', async () => {
    answer = (res) => res.end('x'.repeat(11))
    await expect(
      safeFetch({ maxBytes: 10 })('https://idp.example.com/')
    ).rejects.toThrow('too large')
    // Without a length announced.
    answer = (res) => {
      res.write('x'.repeat(6))
      res.end('x'.repeat(5))
    }
    await expect(
      safeFetch({ maxBytes: 10 })('https://idp.example.com/')
    ).rejects.toThrow('too large')
  })

  it('gives up after its timeout', async () => {
    answer = () => {}
    await expect(
      safeFetch({ timeoutMs: 50 })('https://idp.example.com/')
    ).rejects.toThrow()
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
    for (const entry of [
      'proxy.internal',
      // An empty prefix is no prefix: never read as /0.
      '10.0.0.0/',
      '10.0.0.0/33',
      '10.0.0.0/8.5',
      '10.0.0.0/+8',
      '10.0.0.0/08',
      '10.0.0.0/ 8',
      '10.0.0.0/8/8',
      '::1/129',
      '::/',
    ]) {
      expect(() => createClientIpResolver([entry]), entry).toThrow(
        'TRUSTED_PROXIES'
      )
    }
    expect(() =>
      createClientIpResolver(['0.0.0.0/0', '10.0.0.0/32', '::/0', 'fd00::/128'])
    ).not.toThrow()
  })

  it('does not read a typo as a /0 range', () => {
    // The typo stops the startup rather than trusting every peer.
    expect(() => createClientIpResolver(['10.0.0.0/'])).toThrow(
      'TRUSTED_PROXIES'
    )
    expect(
      createClientIpResolver(['10.0.0.0/8'])('203.0.113.9', '1.2.3.4')
    ).toBe('203.0.113.9')
  })

  it('counts an IPv6 client per /64 network', () => {
    expect(rateLimitKeyOf('203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitKeyOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(
      '2001:db8:1:2::/64'
    )
    // Every address of the network has the same key.
    expect(rateLimitKeyOf('2001:DB8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(rateLimitKeyOf('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(rateLimitKeyOf('::1')).toBe('0:0:0:0::/64')
    expect(rateLimitKeyOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(rateLimitKeyOf('64:ff9b:1:2::192.0.2.1')).toBe('64:ff9b:1:2::/64')
  })
})

describe('R2: an account pre-registered for the address of an SSO member', () => {
  it('the SSO login claims it: the attacker password is gone', async () => {
    const ownerId = await api.createUser('ada@acme.com')
    await api.createOrganization(
      { id: 'acme', domain: 'acme.com', ownerId },
      { connection: oidcConnection('acme'), enforced: false, jit: true }
    )
    const pre = await api.post('/auth/sign-up', {
      email: 'grace@acme.com',
      password: 'attacker chosen passphrase',
    })
    expect(pre.body.status).toBe('verification_sent')

    const first = await ssoLogin('acme', 'grace@acme.com', 'idp-grace')
    expect(first.tokens?.status).toBe('authenticated')
    const grace = await api.tenants.findUserByEmail('grace@acme.com')
    expect(grace?.email_verified).toBe(1)
    expect(await api.tenants.findRole('acme', grace!.id)).toBe('member')

    const attacker = await api.post('/auth/login', {
      username: 'grace@acme.com',
      password: 'attacker chosen passphrase',
    })
    expect(attacker.res.status).toBe(401)
    expect(attacker.body.error).toBe('INVALID_LOGIN')

    const second = await ssoLogin('acme', 'grace@acme.com', 'idp-grace')
    expect(second.tokens?.status).toBe('authenticated')
  })
})

describe('H3: a domain the attacker cannot prove', () => {
  it('gives neither an SSO connection, nor a takeover, nor a lockout', async () => {
    await api.createUser('victim@corp.example')
    await api.createUser('eve@corp.example')
    const token = await mfaAccessTokenOf('eve@corp.example')

    const org = await api.post(
      '/orgs',
      { id: 'evil-corp', name: 'Evil', domain: 'corp.example' },
      token
    )
    expect(org.res.status).toBe(201)
    const verify = await api.post('/orgs/evil-corp/domain/verify', {}, token)
    expect(verify.res.status).toBe(422)
    expect(verify.body.error).toBe('DOMAIN_NOT_VERIFIED')
    const sso = await api.call(
      'PUT',
      '/orgs/evil-corp/sso',
      {
        connection: {
          protocol: 'oidc',
          issuer: idp.issuer,
          clientId: 'c',
          clientSecret: 'attacker-secret',
        },
        enforced: true,
        jit: true,
      },
      token
    )
    expect(sso.res.status).toBe(403)
    expect(sso.body.error).toBe('DOMAIN_NOT_VERIFIED')
    const started = await api.request(
      `/auth/sso/evil-corp/start?redirectTo=${encodeURIComponent(HOME)}`,
      { redirect: 'manual' }
    )
    expect(started.status).toBe(404)

    const victim = await api.login('victim@corp.example')
    expect(victim.body.status).toBe('authenticated')
    const gmail = await api.post(
      '/orgs',
      { id: 'evil-gmail', name: 'Evil', domain: 'gmail.com' },
      token
    )
    expect(gmail.body.error).toBe('PUBLIC_EMAIL_DOMAIN')
  })
})
