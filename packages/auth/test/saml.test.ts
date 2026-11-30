import { createVerify } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError } from '../src/core/errors.js'
import {
  createSamlProtocol,
  type SamlProtocolOptions,
} from '../src/saml/index.js'
import type {
  SamlSsoConnection,
  SsoFlow,
  SsoProtocol,
} from '../src/sso/types.js'
import {
  createFakeSamlIdp,
  createTestSigningKeyPair,
  type FakeSamlResponseInput,
} from './support/fake-saml-idp.js'

const NOW = new Date('2026-03-01T12:00:00Z')
const MINUTE = 60_000

const urls = {
  callback: 'https://api.example.com/auth/sso/acme/acs',
  entityId: 'https://api.example.com/auth/sso/acme/metadata',
}

const idp = createFakeSamlIdp()
const sp = createTestSigningKeyPair('Dotpress SP')

const connectionOf = (
  overrides: Partial<SamlSsoConnection> = {}
): SamlSsoConnection => ({
  id: 'acme',
  protocol: 'saml',
  idpEntityId: idp.entityId,
  idpSsoUrl: idp.ssoUrl,
  idpCertificates: [idp.certificate],
  enabled: true,
  ...overrides,
})

/** `remember` backed by a Set, with its calls. */
const createRemember = () => {
  const seen = new Set<string>()
  const calls: { id: string; expiresAt: Date }[] = []
  return {
    calls,
    remember: async (id: string, expiresAt: Date) => {
      calls.push({ id, expiresAt })
      if (seen.has(id)) return false
      seen.add(id)
      return true
    },
  }
}

interface Login {
  protocol: SsoProtocol
  connection: SamlSsoConnection
  flow: SsoFlow | undefined
  parameters: URLSearchParams
  remember: (id: string, expiresAt: Date) => Promise<boolean>
}

/** Starts a login and answers it at the fake IdP. */
const prepare = async (
  input: FakeSamlResponseInput,
  {
    options,
    connection = connectionOf(),
  }: { options?: SamlProtocolOptions; connection?: SamlSsoConnection } = {}
): Promise<Login> => {
  const protocol = createSamlProtocol(options)
  const { url, flow } = await protocol.start({ connection, urls })
  return {
    protocol,
    connection,
    flow,
    parameters: idp.respond(url, input),
    remember: createRemember().remember,
  }
}

const finish = ({ protocol, connection, flow, parameters, remember }: Login) =>
  protocol.finish({ connection, urls, parameters, flow, remember })

const login = async (
  input: FakeSamlResponseInput,
  setup?: { options?: SamlProtocolOptions; connection?: SamlSsoConnection }
) => finish(await prepare(input, setup))

const expectInvalid = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(AuthError)
  expect((error as AuthError).code).toBe('SSO_ASSERTION_INVALID')
  // Never the XML of the response.
  expect(String((error as AuthError).cause)).not.toContain('<')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createSamlProtocol() options', () => {
  it('rejects unknown and invalid options', () => {
    expect(() =>
      createSamlProtocol({ signingKeys: 'x' } as SamlProtocolOptions)
    ).toThrow('createSamlProtocol(): unknown option "signingKeys".')
    expect(() => createSamlProtocol({ signingKey: 'not a key' })).toThrow(
      'createSamlProtocol(): signingKey must be an RSA private key'
    )
    expect(() =>
      createSamlProtocol({ signingCertificate: sp.certificate })
    ).toThrow('createSamlProtocol(): signingCertificate requires signingKey.')
    expect(() =>
      createSamlProtocol({
        signingKey: sp.privateKey,
        signingCertificate: idp.certificate,
      })
    ).toThrow('createSamlProtocol(): signingCertificate is not of signingKey.')
    expect(() =>
      createSamlProtocol({
        signingKey: sp.privateKey,
        signingCertificate: 'not a certificate',
      })
    ).toThrow('createSamlProtocol(): signingCertificate must be a PEM')
    expect(() =>
      createSamlProtocol({
        clockSkew: '2 minutes',
      } as unknown as SamlProtocolOptions)
    ).toThrow('createSamlProtocol(): clockSkew')
  })

  it('is the saml protocol', () => {
    expect(createSamlProtocol().protocol).toBe('saml')
  })
})

describe('start()', () => {
  it('redirects to the IdP with an AuthnRequest', async () => {
    const protocol = createSamlProtocol()
    const { url, flow } = await protocol.start({
      connection: connectionOf(),
      urls,
    })
    expect(`${url.origin}${url.pathname}`).toBe(idp.ssoUrl)
    const request = idp.readRequest(url)
    expect(flow).toEqual({ requestId: request.id })
    expect(request.issuer).toBe(urls.entityId)
    expect(request.assertionConsumerServiceUrl).toBe(urls.callback)
    expect(request.destination).toBe(idp.ssoUrl)
    expect(request.parameters.has('Signature')).toBe(false)

    const again = await protocol.start({ connection: connectionOf(), urls })
    expect(again.flow.requestId).not.toBe(flow.requestId)
  })

  it('signs the AuthnRequest of a connection with signRequests', async () => {
    const protocol = createSamlProtocol({ signingKey: sp.privateKey })
    const { url } = await protocol.start({
      connection: connectionOf({ signRequests: true }),
      urls,
    })
    const { parameters } = idp.readRequest(url)
    expect(parameters.get('SigAlg')).toBe(
      'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
    )
    const octets = url.search
      .slice(1)
      .split('&')
      .filter(
        (token) =>
          token.startsWith('SAMLRequest=') || token.startsWith('SigAlg=')
      )
      .join('&')
    const verified = createVerify('RSA-SHA256')
      .update(octets)
      .verify(sp.certificate, parameters.get('Signature') ?? '', 'base64')
    expect(verified).toBe(true)
  })

  it('requires signingKey for a connection with signRequests', async () => {
    await expect(
      createSamlProtocol().start({
        connection: connectionOf({ signRequests: true }),
        urls,
      })
    ).rejects.toThrow(TypeError)
  })
})

describe('finish()', () => {
  it('returns the profile of a valid response', async () => {
    const prepared = await prepare({
      nameId: 'alice-123',
      email: ' Alice@Example.COM ',
      attributes: { displayName: 'Alice Martin', groups: ['admins', 'dev'] },
    })
    expect(await finish(prepared)).toEqual({
      subject: 'alice-123',
      email: 'alice@example.com',
      // The connection does not trust the addresses of its IdP.
      emailVerified: false,
      name: 'Alice Martin',
      attributes: {
        email: ' Alice@Example.COM ',
        displayName: 'Alice Martin',
        groups: ['admins', 'dev'],
      },
      mfa: false,
    })
  })

  it('refuses a signature or a digest in SHA-1', async () => {
    await expectInvalid(login({ nameId: 'alice', sha1: true }))
    await expectInvalid(
      login(
        {
          nameId: 'alice',
          signAssertion: false,
          signResponse: true,
          sha1: true,
        },
        { connection: connectionOf({ wantAssertionsSigned: false }) }
      )
    )
  })

  it('refuses a transient NameID', async () => {
    await expectInvalid(
      login({
        nameId: '_a1b2c3',
        nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
      })
    )
  })

  it('rejects a missing or malformed SAMLResponse', async () => {
    const prepared = await prepare({ nameId: 'alice' })
    await expectInvalid(
      finish({ ...prepared, parameters: new URLSearchParams() })
    )
    await expectInvalid(
      finish({
        ...prepared,
        parameters: new URLSearchParams({ SAMLResponse: 'bm90IHhtbA==' }),
      })
    )
  })

  it('rejects a tampered response', async () => {
    const prepared = await prepare({ nameId: 'alice' })
    const xml = Buffer.from(
      prepared.parameters.get('SAMLResponse') ?? '',
      'base64'
    )
      .toString('utf8')
      .replace('>alice<', '>mallory<')
    await expectInvalid(
      finish({
        ...prepared,
        parameters: new URLSearchParams({
          SAMLResponse: Buffer.from(xml).toString('base64'),
        }),
      })
    )
  })

  it('rejects a response signed with another key', async () => {
    await expectInvalid(login({ nameId: 'alice', signWithOtherKey: true }))
  })

  it('accepts any certificate of the connection (rotation)', async () => {
    const previous = createTestSigningKeyPair('Previous IdP key')
    for (const idpCertificates of [
      [previous.certificate, idp.certificate],
      [idp.certificate, previous.certificate],
    ]) {
      const profile = await login(
        { nameId: 'alice' },
        { connection: connectionOf({ idpCertificates }) }
      )
      expect(profile.subject).toBe('alice')
    }
    await expectInvalid(
      login(
        { nameId: 'alice' },
        {
          connection: connectionOf({ idpCertificates: [previous.certificate] }),
        }
      )
    )
  })

  it('accepts a base64 certificate without PEM armor', async () => {
    const base64 = idp.certificate
      .replace(/-----[^-]+-----/g, '')
      .replace(/\s/g, '')
    const profile = await login(
      { nameId: 'alice' },
      { connection: connectionOf({ idpCertificates: [base64] }) }
    )
    expect(profile.subject).toBe('alice')
  })

  it('requires a signed assertion unless wantAssertionsSigned is false', async () => {
    const input = { nameId: 'alice', signAssertion: false, signResponse: true }
    await expectInvalid(login(input))
    const profile = await login(input, {
      connection: connectionOf({ wantAssertionsSigned: false }),
    })
    expect(profile.subject).toBe('alice')
    await expectInvalid(
      login(
        { nameId: 'alice', signAssertion: false },
        { connection: connectionOf({ wantAssertionsSigned: false }) }
      )
    )
  })

  it('accepts a signed response and a signed assertion', async () => {
    const profile = await login({ nameId: 'alice', signResponse: true })
    expect(profile.subject).toBe('alice')
  })

  it('rejects another issuer', async () => {
    await expectInvalid(
      login({ nameId: 'alice', issuer: 'https://evil.example.com' })
    )
  })

  it('rejects another audience', async () => {
    await expectInvalid(
      login({ nameId: 'alice', audience: 'https://other.example.com' })
    )
  })

  it('rejects another recipient or destination', async () => {
    await expectInvalid(
      login({
        nameId: 'alice',
        recipient: 'https://evil.example.com/acs',
        destination: urls.callback,
      })
    )
    await expectInvalid(
      login({ nameId: 'alice', destination: 'https://evil.example.com/acs' })
    )
  })

  it('rejects a response to another request', async () => {
    await expectInvalid(login({ nameId: 'alice', inResponseTo: '_other' }))
  })

  it('rejects a response without InResponseTo to a request', async () => {
    const prepared = await prepare({ nameId: 'alice' })
    await expectInvalid(
      finish({
        ...prepared,
        parameters: idp.respond(undefined, {
          nameId: 'alice',
          audience: urls.entityId,
          recipient: urls.callback,
        }),
      })
    )
  })

  describe('IdP-initiated', () => {
    const unsolicited = () =>
      idp.respond(undefined, {
        nameId: 'alice',
        audience: urls.entityId,
        recipient: urls.callback,
      })

    it('is refused by default', async () => {
      await expectInvalid(
        createSamlProtocol().finish({
          connection: connectionOf(),
          urls,
          parameters: unsolicited(),
          flow: undefined,
          remember: createRemember().remember,
        })
      )
    })

    it('is accepted with allowIdpInitiated, without InResponseTo', async () => {
      const connection = connectionOf({ allowIdpInitiated: true })
      const protocol = createSamlProtocol()
      const profile = await protocol.finish({
        connection,
        urls,
        parameters: unsolicited(),
        flow: undefined,
        remember: createRemember().remember,
      })
      expect(profile.subject).toBe('alice')

      const { url } = await protocol.start({ connection, urls })
      await expectInvalid(
        protocol.finish({
          connection,
          urls,
          parameters: idp.respond(url, { nameId: 'alice' }),
          flow: undefined,
          remember: createRemember().remember,
        })
      )
    })
  })

  describe('validity', () => {
    it('rejects an expired assertion, after the clock skew', async () => {
      const valid = await prepare({ nameId: 'alice' })
      vi.setSystemTime(NOW.getTime() + 6 * MINUTE)
      expect((await finish(valid)).subject).toBe('alice')

      vi.setSystemTime(NOW)
      const expired = await prepare({ nameId: 'alice' })
      vi.setSystemTime(NOW.getTime() + 7 * MINUTE)
      await expectInvalid(finish(expired))
    })

    it('rejects an expired assertion without clock skew', async () => {
      const prepared = await prepare(
        { nameId: 'alice' },
        { options: { clockSkew: 0 } }
      )
      vi.setSystemTime(NOW.getTime() + 5 * MINUTE)
      await expectInvalid(finish(prepared))
    })

    it('rejects an assertion not yet valid, after the clock skew', async () => {
      const soon = new Date(NOW.getTime() + MINUTE)
      expect((await login({ nameId: 'alice', notBefore: soon })).subject).toBe(
        'alice'
      )
      await expectInvalid(
        login({
          nameId: 'alice',
          notBefore: new Date(NOW.getTime() + 3 * MINUTE),
        })
      )
      await expectInvalid(
        login(
          { nameId: 'alice', notBefore: soon },
          { options: { clockSkew: 0 } }
        )
      )
    })
  })

  it('rejects a replayed assertion', async () => {
    const prepared = await prepare({ nameId: 'alice', assertionId: '_a1' })
    const { calls, remember } = createRemember()
    expect((await finish({ ...prepared, remember })).subject).toBe('alice')
    await expectInvalid(finish({ ...prepared, remember }))
    expect(calls).toEqual([
      {
        id: 'saml:acme:_a1',
        expiresAt: new Date(NOW.getTime() + 7 * MINUTE),
      },
      {
        id: 'saml:acme:_a1',
        expiresAt: new Date(NOW.getTime() + 7 * MINUTE),
      },
    ])
  })

  it('rejects a response whose status is not Success', async () => {
    await expectInvalid(
      login({
        nameId: 'alice',
        status: 'urn:oasis:names:tc:SAML:2.0:status:Responder',
      })
    )
  })
})

describe('profile mapping', () => {
  it('reads the email of an emailAddress NameID, verified with trustEmail', async () => {
    const response = {
      nameId: 'Bob@Example.com',
      nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    }
    expect(await login(response)).toMatchObject({
      subject: 'Bob@Example.com',
      email: 'bob@example.com',
      emailVerified: false,
    })
    const trusted = await login(response, {
      connection: connectionOf({ trustEmail: true }),
    })
    expect(trusted).toMatchObject({
      email: 'bob@example.com',
      emailVerified: true,
    })
  })

  it('reads the email of the common attributes', async () => {
    for (const name of [
      'mail',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    ]) {
      const profile = await login({
        nameId: 'bob',
        attributes: { [name]: 'BOB@example.com' },
      })
      expect(profile.email).toBe('bob@example.com')
    }
  })

  it('has no email without one', async () => {
    const profile = await login({ nameId: 'bob' })
    expect(profile).toMatchObject({
      email: undefined,
      emailVerified: false,
      name: undefined,
      attributes: {},
    })
  })

  it('reads the name of the claims', async () => {
    expect(
      (await login({ nameId: 'bob', attributes: { name: 'Bob Stone' } })).name
    ).toBe('Bob Stone')
    const profile = await login({
      nameId: 'bob',
      attributes: {
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname':
          'Bob',
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname':
          'Stone',
      },
    })
    expect(profile.name).toBe('Bob Stone')
  })

  it('reports an MFA authentication context', async () => {
    for (const authnContext of [
      'http://schemas.microsoft.com/claims/multipleauthn',
      'https://refeds.org/profile/mfa',
      'urn:example:ac:classes:MultiFactorContract',
    ]) {
      expect((await login({ nameId: 'bob', authnContext })).mfa).toBe(true)
    }
    expect(
      (
        await login({
          nameId: 'bob',
          authnContext: 'urn:oasis:names:tc:SAML:2.0:ac:classes:Password',
        })
      ).mfa
    ).toBe(false)
  })
})

describe('metadata()', () => {
  it('describes the service provider', () => {
    const xml =
      createSamlProtocol().metadata?.({ connection: connectionOf(), urls }) ??
      ''
    expect(xml).toContain(`entityID="${urls.entityId}"`)
    expect(xml).toContain(
      `Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${urls.callback}"`
    )
    expect(xml).toContain('AuthnRequestsSigned="false"')
    expect(xml).toContain('WantAssertionsSigned="true"')
    expect(xml).not.toContain('X509Certificate')

    const unsigned =
      createSamlProtocol().metadata?.({
        connection: connectionOf({ wantAssertionsSigned: false }),
        urls,
      }) ?? ''
    expect(unsigned).not.toContain('WantAssertionsSigned="true"')
  })

  it('publishes the signing certificate of signed requests', () => {
    const xml =
      createSamlProtocol({
        signingKey: sp.privateKey,
        signingCertificate: sp.certificate,
      }).metadata?.({
        connection: connectionOf({ signRequests: true }),
        urls,
      }) ?? ''
    expect(xml).toContain('AuthnRequestsSigned="true"')
    expect(xml).toContain('use="signing"')
    const base64 = sp.certificate
      .replace(/-----[^-]+-----/g, '')
      .replace(/\s/g, '')
    expect(xml.replace(/\s/g, '')).toContain(base64)
  })

  it('requires signingCertificate for signed requests', () => {
    expect(() =>
      createSamlProtocol({ signingKey: sp.privateKey }).metadata?.({
        connection: connectionOf({ signRequests: true }),
        urls,
      })
    ).toThrow(TypeError)
  })
})
