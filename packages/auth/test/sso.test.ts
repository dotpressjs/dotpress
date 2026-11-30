import { createMemoryRateLimitStore } from '@dotpress/core'
import { createTestApp } from '@dotpress/testing'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authPlugin,
  createAuth,
  ssoRejected,
  type AuthEvent,
  type AuthOptions,
  type SamlSsoConnection,
  type SsoConnection,
  type SsoResolveUserInput,
} from '../src/index.js'
import { createSso, type SsoOptions } from '../src/sso/index.js'
import {
  createFakeOidcProvider,
  createMemoryDataProvider,
  createMessageOutbox,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
  type MemoryUser,
} from '../src/testing/index.js'
import { createSamlProtocol } from '../src/saml/index.js'
import { keys, plainHasher } from './support.js'
import { createFakeSamlIdp } from './support/fake-saml-idp.js'

const APP = 'https://app.example.com/after-login'

const ADA: MemoryUser = {
  id: 'u1',
  username: 'ada@acme.com',
  email: 'ada@acme.com',
  emailVerified: true,
  passwordHash: 'plain:correct horse',
}

const SECRET_KEY = {
  id: 'k1',
  key: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

const setup = async (
  settings: Partial<AuthOptions> = {},
  sso: Partial<Omit<SsoOptions, 'connections' | 'findConnection'>> = {}
) => {
  const idp = createFakeOidcProvider({
    issuer: 'https://idp.acme.com',
    clientSecret: 'secret',
  })
  const connection: SsoConnection = {
    id: 'acme',
    protocol: 'oidc',
    issuer: idp.issuer,
    clientId: 'client',
    clientSecret: 'secret',
    enabled: true,
  }
  const dataProvider = createMemoryDataProvider({ users: [ADA] })
  const events: AuthEvent[] = []
  const outbox = createMessageOutbox()
  const resolved: SsoResolveUserInput[] = []
  const auth = createAuth({
    keys,
    issuer: 'https://api.example.com',
    dataProvider,
    password: { hasher: plainHasher },
    onEvent: (event) => void events.push(event),
    messages: { send: outbox.send },
    secrets: { keys: [SECRET_KEY] },
    redirects: { allowed: ['https://app.example.com'] },
    cookies: { enabled: true, secure: false },
    handoff: true,
    links: { baseUrl: 'https://app.example.com' },
    passwordReset: true,
    magicLink: true,
    signUp: true,
    sso: createSso({
      baseUrl: 'http://localhost/auth',
      connections: [connection],
      fetch: idp.fetch,
      discover: async (email) =>
        email.endsWith('@acme.com')
          ? { connectionId: 'acme', enforced: true }
          : undefined,
      resolveUser: async (input) => {
        resolved.push(input)
        if (input.profile.email === 'mallory@acme.com') {
          throw ssoRejected('MEMBER_INACTIVE')
        }
        if (input.existingUserId) return { userId: input.existingUserId }
        const account = await dataProvider.users.findByEmail(
          input.profile.email!
        )
        return { userId: account!.userId }
      },
      ...sso,
    }),
    ...settings,
  })
  const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
  return { fetch: fetch as Fetch, idp, events, resolved, dataProvider }
}

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0]!)
    .filter((cookie) => !cookie.endsWith('='))

const post = async (fetch: Fetch, path: string, body: unknown) => {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { res, body: await res.json() }
}

/** Starts a login with the connection, consents, and calls the callback. */
const ssoLogin = async (
  { fetch, idp }: { fetch: Fetch; idp: FakeOidcProvider },
  consent: FakeOidcAuthorizeInput,
  query = ''
) => {
  const started = await fetch(
    `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}${query}`,
    { redirect: 'manual' }
  )
  expect(started.status).toBe(302)
  const parameters = idp.authorize(started.headers.get('location')!, consent)
  const res = await fetch(`/auth/sso/acme/oidc/callback?${parameters}`, {
    redirect: 'manual',
    headers: { cookie: cookiesOf(started).join('; ') },
  })
  return { res, location: new URL(res.headers.get('location')!) }
}

const ADA_AT_IDP = { subject: 'idp-ada', email: 'ada@acme.com' }

describe('SSO discovery and enforcement', () => {
  it('routes an address to its connection', async () => {
    const { fetch } = await setup()
    expect(
      (await post(fetch, '/auth/sso/discover', { email: 'Ada@Acme.com' })).body
    ).toEqual({
      connectionId: 'acme',
      enforced: true,
    })
    expect(
      (await post(fetch, '/auth/sso/discover', { email: 'bob@other.com' })).body
    ).toEqual({ connectionId: null })
  })

  it('blocks the password login, the reset, the magic link and the sign-up', async () => {
    const { fetch } = await setup()
    const login = await post(fetch, '/auth/login', {
      username: 'ada@acme.com',
      password: 'correct horse',
    })
    expect(login.res.status).toBe(403)
    expect(login.body).toMatchObject({
      error: 'SSO_REQUIRED',
      data: { connectionId: 'acme' },
    })
    for (const [path, body] of [
      ['/auth/password/forgot', { email: 'ada@acme.com' }],
      ['/auth/magic-link', { email: 'ada@acme.com' }],
      [
        '/auth/sign-up',
        { email: 'eve@acme.com', password: 'long passphrase 1' },
      ],
    ] as const) {
      const answer = await post(fetch, path, body)
      expect(answer.body.error, path).toBe('SSO_REQUIRED')
    }
  })
})

describe('SSO login with OIDC', () => {
  it('logs in, links the identity, and sets the cookies', async () => {
    const app = await setup()
    const { res, location } = await ssoLogin(app, ADA_AT_IDP)
    expect(location.href).toBe(APP)
    expect(
      cookiesOf(res).some((cookie) =>
        cookie.startsWith('dotpress_refresh_token=')
      )
    ).toBe(true)
    expect(app.resolved[0]).toMatchObject({
      existingUserId: undefined,
      provider: 'sso:acme',
    })
    expect(app.events).toContainEqual(
      expect.objectContaining({ type: 'identity.linked', userId: 'u1' })
    )
    expect(app.events.at(-1)).toMatchObject({
      type: 'sso.login_succeeded',
      userId: 'u1',
      connectionId: 'acme',
    })

    await ssoLogin(app, ADA_AT_IDP)
    expect(app.resolved[1]!.existingUserId).toBe('u1')
  })

  it('hands a code in body mode; amr has mfa only with trustIdpMfa', async () => {
    const plain = await setup({ handoff: { pkce: 'optional' } })
    const consent = { ...ADA_AT_IDP, claims: { amr: ['pwd', 'mfa'] } }
    const first = await ssoLogin(plain, consent, '&mode=body')
    const code = first.location.searchParams.get('code')
    const tokens = await post(plain.fetch, '/auth/token', { code })
    expect(decodeJwt(tokens.body.accessToken).amr).toEqual(['fed'])

    const trusted = await setup(
      { handoff: { pkce: 'optional' } },
      { trustIdpMfa: true }
    )
    const second = await ssoLogin(trusted, consent, '&mode=body')
    const exchanged = await post(trusted.fetch, '/auth/token', {
      code: second.location.searchParams.get('code'),
    })
    expect(decodeJwt(exchanged.body.accessToken).amr).toEqual(['fed', 'mfa'])
  })

  it('maps a rejection of resolveUser to SSO_REJECTED', async () => {
    const app = await setup()
    const { location } = await ssoLogin(app, {
      subject: 'idp-mallory',
      email: 'mallory@acme.com',
    })
    expect(location.searchParams.get('error')).toBe('SSO_REJECTED')
    expect(app.events.at(-1)).toMatchObject({
      type: 'sso.login_failed',
      reason: 'SSO_REJECTED',
    })
  })

  it('refuses an invalid answer, a callback without state, and unknown connections', async () => {
    const app = await setup()
    const forged = await ssoLogin(app, { ...ADA_AT_IDP, nonce: 'forged' })
    expect(forged.location.searchParams.get('error')).toBe(
      'SSO_ASSERTION_INVALID'
    )

    const started = await app.fetch('/auth/sso/acme/start', {
      redirect: 'manual',
    })
    const parameters = app.idp.authorize(
      started.headers.get('location')!,
      ADA_AT_IDP
    )
    const noState = await app.fetch(
      `/auth/sso/acme/oidc/callback?${parameters}`,
      { redirect: 'manual' }
    )
    expect(
      new URL(noState.headers.get('location')!).searchParams.get('error')
    ).toBe('OAUTH_STATE_INVALID')

    const unknown = await app.fetch('/auth/sso/other/start', {
      redirect: 'manual',
    })
    expect(unknown.status).toBe(404)
  })

  it('asks a second factor through the challenge parameter', async () => {
    const app = await setup({ mfa: { email: true, required: 'always' } })
    const { location } = await ssoLogin(app, ADA_AT_IDP)
    expect(location.searchParams.get('challenge')).toBeTruthy()
  })
})

describe('SSO login with SAML', () => {
  const UNSOLICITED = {
    nameId: 'ada',
    audience: 'http://localhost/auth/sso/acme/saml/metadata',
    recipient: 'http://localhost/auth/sso/acme/saml/acs',
  }

  const setupSaml = async (connection: Partial<SamlSsoConnection> = {}) => {
    const idp = createFakeSamlIdp()
    const dataProvider = createMemoryDataProvider({ users: [ADA] })
    const events: AuthEvent[] = []
    const auth = createAuth({
      keys,
      issuer: 'https://api.example.com',
      dataProvider,
      onEvent: (event) => void events.push(event),
      secrets: { keys: [SECRET_KEY] },
      redirects: { allowed: ['https://app.example.com'] },
      cookies: { enabled: true, secure: false },
      sso: createSso({
        baseUrl: 'http://localhost/auth',
        protocols: [createSamlProtocol()],
        replayStore: createMemoryRateLimitStore(),
        connections: [
          {
            id: 'acme',
            protocol: 'saml',
            idpEntityId: idp.entityId,
            idpSsoUrl: idp.ssoUrl,
            idpCertificates: [idp.certificate],
            enabled: true,
            ...connection,
          },
        ],
        resolveUser: async ({ existingUserId }) => ({
          userId: existingUserId ?? 'u1',
        }),
      }),
    })
    const { fetch } = await createTestApp({ plugins: [authPlugin(auth)] })
    return { fetch: fetch as Fetch, idp, events }
  }

  const acs = (fetch: Fetch, parameters: URLSearchParams, cookies: string[]) =>
    fetch('/auth/sso/acme/saml/acs', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookies.join('; '),
      },
      body: parameters.toString(),
    })

  const errorOf = (res: Response) =>
    new URL(res.headers.get('location')!).searchParams.get('error')

  it('logs in with a response to its AuthnRequest', async () => {
    const { fetch, idp, events } = await setupSaml()
    const started = await fetch(
      `/auth/sso/acme/start?redirectTo=${encodeURIComponent(APP)}`,
      { redirect: 'manual' }
    )
    const requestUrl = started.headers.get('location')!
    expect(requestUrl.startsWith(idp.ssoUrl)).toBe(true)
    const res = await acs(
      fetch,
      idp.respond(requestUrl, { nameId: 'ada', email: 'ada@acme.com' }),
      cookiesOf(started)
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe(APP)
    expect(events.at(-1)).toMatchObject({
      type: 'sso.login_succeeded',
      userId: 'u1',
    })
  })

  it('refuses IdP-initiated responses by default, and replays when allowed', async () => {
    const refused = await setupSaml()
    const unsolicited = refused.idp.respond(undefined, UNSOLICITED)
    expect(errorOf(await acs(refused.fetch, unsolicited, []))).toBe(
      'SSO_ASSERTION_INVALID'
    )

    const allowed = await setupSaml({ allowIdpInitiated: true })
    const response = allowed.idp.respond(undefined, UNSOLICITED)
    const first = await acs(allowed.fetch, response, [])
    expect(errorOf(first)).toBeNull()
    const replay = await acs(allowed.fetch, response, [])
    expect(errorOf(replay)).toBe('SSO_ASSERTION_INVALID')
  })

  it('publishes the service provider metadata', async () => {
    const { fetch } = await setupSaml()
    const res = await fetch('/auth/sso/acme/saml/metadata')
    expect(res.headers.get('content-type')).toContain(
      'application/samlmetadata+xml'
    )
    const xml = await res.text()
    expect(xml).toContain(
      'entityID="http://localhost/auth/sso/acme/saml/metadata"'
    )
    expect(xml).toContain('http://localhost/auth/sso/acme/saml/acs')
  })
})
