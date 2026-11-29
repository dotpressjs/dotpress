import { createHash } from 'node:crypto'
import {
  decodeProtectedHeader,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError } from '../src/core/errors.js'
import {
  createAppleProvider,
  createGitHubProvider,
  createGoogleProvider,
  createMicrosoftProvider,
  createOAuth,
  createOAuth2Provider,
  createOidcProvider,
  type GitHubProviderOptions,
  type GoogleProviderOptions,
  type OAuthFeature,
  type OAuthOptions,
  type OidcProviderOptions,
} from '../src/oauth/index.js'
import {
  createFakeOidcProvider,
  type FakeOidcAuthorizeInput,
  type FakeOidcProvider,
} from '../src/testing/oidc.js'

const NOW = new Date('2030-01-01T10:00:00Z')
const BASE_URL = 'https://api.example.com/auth'
const redirectUriOf = (provider: string) =>
  `${BASE_URL}/oauth/${provider}/callback`

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

const s256 = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url')

const setup = (
  provider: Partial<OidcProviderOptions> = {},
  idpOptions: { clientSecret?: string } = { clientSecret: 'secret' }
) => {
  const idp = createFakeOidcProvider(idpOptions)
  const oauth = createOAuth({
    redirectBaseUrl: BASE_URL,
    providers: [
      createOidcProvider({
        id: 'idp',
        issuer: idp.issuer,
        clientId: 'app',
        clientSecret: 'secret',
        fetch: idp.fetch,
        ...provider,
      }),
    ],
  })
  return { idp, oauth }
}

const start = async (oauth: OAuthFeature, provider = 'idp') => {
  const secrets = oauth.createSecrets()
  const url = await oauth.authorizationUrl({
    provider,
    redirectUri: redirectUriOf(provider),
    secrets,
  })
  return { secrets, url }
}

const flow = async (
  oauth: OAuthFeature,
  idp: FakeOidcProvider,
  input: FakeOidcAuthorizeInput = { subject: 'u-42' }
) => {
  const { secrets, url } = await start(oauth)
  const parameters = idp.authorize(url, input)
  return oauth.callback({
    provider: 'idp',
    redirectUri: redirectUriOf('idp'),
    parameters,
    secrets,
  })
}

const failure = async (promise: Promise<unknown>): Promise<AuthError> => {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(AuthError)
  return error as AuthError
}

describe('createOAuth() with an OpenID Connect provider', () => {
  it('builds the authorization URL with PKCE, state and nonce', async () => {
    const { oauth } = setup()
    const { secrets, url } = await start(oauth)

    expect(`${url.origin}${url.pathname}`).toBe(
      'https://idp.example.com/authorize'
    )
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'app',
      redirect_uri: 'https://api.example.com/auth/oauth/idp/callback',
      response_type: 'code',
      scope: 'openid email profile',
      state: secrets.state,
      nonce: secrets.nonce,
      code_challenge: s256(secrets.codeVerifier),
      code_challenge_method: 'S256',
    })
    expect(oauth.providers).toEqual([{ id: 'idp', responseMode: 'query' }])
    expect(oauth.options).toEqual({
      signUp: true,
      linking: 'explicit',
      storeTokens: false,
      redirectBaseUrl: BASE_URL,
    })
  })

  it('gives the profile of the ID token, with a normalized address', async () => {
    const { oauth, idp } = setup()
    const { secrets, url } = await start(oauth)
    const profile = await oauth.callback({
      provider: 'idp',
      redirectUri: redirectUriOf('idp'),
      parameters: idp.authorize(url, {
        subject: 'u-42',
        email: '  Ada@Example.COM ',
        name: 'Ada Lovelace',
      }),
      secrets,
    })

    expect(profile).toMatchObject({
      subject: 'u-42',
      email: 'ada@example.com',
      emailVerified: true,
      name: 'Ada Lovelace',
      picture: undefined,
      tokens: {
        accessToken: expect.any(String),
        expiresAt: NOW.getTime() / 1000 + 3600,
        scope: 'openid email profile',
      },
    })
    expect(profile.claims).toMatchObject({
      iss: idp.issuer,
      aud: 'app',
      sub: 'u-42',
      nonce: secrets.nonce,
    })
  })

  it('reads email_verified, unless trustEmailVerified is false', async () => {
    const unverified = setup()
    expect(
      await flow(unverified.oauth, unverified.idp, {
        subject: 'u-42',
        email: 'ada@example.com',
        emailVerified: false,
      })
    ).toMatchObject({ email: 'ada@example.com', emailVerified: false })

    const untrusted = setup({ trustEmailVerified: false })
    expect(
      await flow(untrusted.oauth, untrusted.idp, {
        subject: 'u-42',
        email: 'ada@example.com',
      })
    ).toMatchObject({ email: 'ada@example.com', emailVerified: false })
  })

  it('authenticates a public client with PKCE only', async () => {
    const { oauth, idp } = setup({ clientSecret: undefined }, {})
    expect(await flow(oauth, idp)).toMatchObject({ subject: 'u-42' })
  })

  it('rejects a wrong client secret', async () => {
    const { oauth, idp } = setup({ clientSecret: 'wrong' })
    expect((await failure(flow(oauth, idp))).code).toBe('OAUTH_FAILED')
  })

  it('rejects a state mismatch', async () => {
    const { oauth, idp } = setup()
    const error = await failure(
      flow(oauth, idp, { subject: 'u-42', state: 'forged' })
    )
    expect(error.code).toBe('OAUTH_FAILED')
  })

  it('rejects a refused consent', async () => {
    const { oauth, idp } = setup()
    const error = await failure(
      flow(oauth, idp, { subject: 'u-42', error: 'access_denied' })
    )
    expect(error.code).toBe('OAUTH_FAILED')
    expect(String(error.cause)).toContain('access_denied')
  })

  it('rejects an ID token of another nonce, without leaking the tokens', async () => {
    const { oauth, idp } = setup()
    const error = await failure(
      flow(oauth, idp, { subject: 'u-42', nonce: 'replayed' })
    )
    expect(error.code).toBe('OAUTH_FAILED')
    expect(error.message).toBe('OAUTH_FAILED')
    expect(String(error.cause)).not.toContain('eyJ')
  })

  it('rejects a replayed code', async () => {
    const { oauth, idp } = setup()
    const { secrets, url } = await start(oauth)
    const input = {
      provider: 'idp',
      redirectUri: redirectUriOf('idp'),
      parameters: idp.authorize(url, { subject: 'u-42' }),
      secrets,
    }
    await oauth.callback(input)

    expect((await failure(oauth.callback(input))).code).toBe('OAUTH_FAILED')
  })

  it('rejects an expired code', async () => {
    const { oauth, idp } = setup()
    const { secrets, url } = await start(oauth)
    const parameters = idp.authorize(url, { subject: 'u-42' })
    vi.setSystemTime(NOW.getTime() + 61_000)

    const error = await failure(
      oauth.callback({
        provider: 'idp',
        redirectUri: redirectUriOf('idp'),
        parameters,
        secrets,
      })
    )
    expect(error.code).toBe('OAUTH_FAILED')
  })

  it('rejects a wrong PKCE verifier or redirect URI', async () => {
    const { oauth, idp } = setup()
    for (const change of [
      { codeVerifier: oauth.createSecrets().codeVerifier },
      { redirectUri: redirectUriOf('other') },
    ]) {
      const { secrets, url } = await start(oauth)
      const error = await failure(
        oauth.callback({
          provider: 'idp',
          redirectUri: change.redirectUri ?? redirectUriOf('idp'),
          parameters: idp.authorize(url, { subject: 'u-42' }),
          secrets: { ...secrets, ...change },
        })
      )
      expect(error.code).toBe('OAUTH_FAILED')
    }
  })

  it('answers PROVIDER_UNAVAILABLE on 503, and discovers again after', async () => {
    const { oauth, idp } = setup()
    idp.setUnavailable(true)
    expect((await failure(start(oauth))).code).toBe('PROVIDER_UNAVAILABLE')

    idp.setUnavailable(false)
    const { secrets, url } = await start(oauth)
    const parameters = idp.authorize(url, { subject: 'u-42' })
    idp.setUnavailable(true)
    const error = await failure(
      oauth.callback({
        provider: 'idp',
        redirectUri: redirectUriOf('idp'),
        parameters,
        secrets,
      })
    )
    expect(error.code).toBe('PROVIDER_UNAVAILABLE')
  })

  it('answers PROVIDER_UNAVAILABLE on a network error', async () => {
    const { oauth } = setup({
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    })
    const error = await failure(start(oauth))
    expect(error.code).toBe('PROVIDER_UNAVAILABLE')
    expect(error.cause).toBeInstanceOf(TypeError)
  })

  it('discovers the provider once', async () => {
    const idp = createFakeOidcProvider()
    const urls: string[] = []
    const oauth = createOAuth({
      redirectBaseUrl: BASE_URL,
      providers: [
        createOidcProvider({
          id: 'idp',
          issuer: idp.issuer,
          clientId: 'app',
          fetch: (input, init) => {
            urls.push(String(input))
            return idp.fetch(input, init)
          },
        }),
      ],
    })
    await flow(oauth, idp)
    await flow(oauth, idp)

    expect(
      urls.filter((url) => url.endsWith('/.well-known/openid-configuration'))
    ).toHaveLength(1)
  })

  it('rejects an unknown provider', async () => {
    const { oauth } = setup()
    await expect(start(oauth, 'nope')).rejects.toThrow(
      'createOAuth(): unknown provider "nope".'
    )
  })
})

describe('createGitHubProvider()', () => {
  const stubGitHub = (emails: unknown[]) => {
    const requests: Request[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      requests.push(request.clone())
      const url = request.url
      if (url === 'https://github.com/login/oauth/access_token') {
        const form = new URLSearchParams(await request.text())
        if (form.get('code') !== 'gh-code') {
          return Response.json({ error: 'bad_verification_code' })
        }
        return Response.json({
          access_token: 'gho_token',
          token_type: 'bearer',
          scope: 'read:user,user:email',
        })
      }
      if (request.headers.get('authorization') !== 'Bearer gho_token') {
        return Response.json({ message: 'Bad credentials' }, { status: 401 })
      }
      if (url === 'https://api.github.com/user') {
        return Response.json({
          id: 583231,
          login: 'octocat',
          name: 'The Octocat',
          avatar_url: 'https://avatars.githubusercontent.com/u/583231',
          email: 'public@example.com',
        })
      }
      if (url === 'https://api.github.com/user/emails') {
        return Response.json(emails)
      }
      return new Response('Not found', { status: 404 })
    }
    const oauth = createOAuth({
      redirectBaseUrl: BASE_URL,
      providers: [
        createGitHubProvider({
          clientId: 'gh-app',
          clientSecret: 'gh-secret',
          fetch,
        }),
      ],
    })
    return { oauth, requests }
  }

  const githubCallback = async (oauth: OAuthFeature, code = 'gh-code') => {
    const { secrets, url } = await start(oauth, 'github')
    return {
      url,
      secrets,
      profile: oauth.callback({
        provider: 'github',
        redirectUri: redirectUriOf('github'),
        parameters: new URLSearchParams({ code, state: secrets.state }),
        secrets,
      }),
    }
  }

  it('gives the verified primary address', async () => {
    const { oauth, requests } = stubGitHub([
      { email: 'old@example.com', primary: false, verified: true },
      { email: 'Octo@Example.com', primary: true, verified: true },
    ])
    const { url, secrets, profile } = await githubCallback(oauth)

    expect(`${url.origin}${url.pathname}`).toBe(
      'https://github.com/login/oauth/authorize'
    )
    expect(url.searchParams.get('scope')).toBe('read:user user:email')
    expect(url.searchParams.has('nonce')).toBe(false)
    expect(url.searchParams.get('code_challenge')).toBe(
      s256(secrets.codeVerifier)
    )
    expect(await profile).toMatchObject({
      subject: '583231',
      email: 'octo@example.com',
      emailVerified: true,
      name: 'The Octocat',
      picture: 'https://avatars.githubusercontent.com/u/583231',
      claims: { login: 'octocat' },
      tokens: { accessToken: 'gho_token' },
    })
    const form = new URLSearchParams(await requests[0]!.text())
    expect(form.get('client_id')).toBe('gh-app')
    expect(form.get('client_secret')).toBe('gh-secret')
    expect(form.get('code_verifier')).toBe(secrets.codeVerifier)
  })

  it('marks an unverified primary address unverified', async () => {
    const { oauth } = stubGitHub([
      { email: 'octo@example.com', primary: true, verified: false },
    ])
    expect(await (await githubCallback(oauth)).profile).toMatchObject({
      email: 'octo@example.com',
      emailVerified: false,
    })
  })

  it('rejects an invalid code', async () => {
    const { oauth } = stubGitHub([])
    const { profile } = await githubCallback(oauth, 'wrong')
    expect((await failure(profile)).code).toBe('OAUTH_FAILED')
  })
})

describe('createAppleProvider()', () => {
  it('signs an ES256 client secret and reads the user form field', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', {
      extractable: true,
    })
    const idp = createFakeOidcProvider({ issuer: 'https://appleid.apple.com' })
    const forms: URLSearchParams[] = []
    const oauth = createOAuth({
      redirectBaseUrl: BASE_URL,
      providers: [
        createAppleProvider({
          clientId: 'com.example.notes.web',
          teamId: 'A1B2C3D4E5',
          keyId: 'F6G7H8I9J0',
          privateKey: await exportPKCS8(privateKey),
          fetch: async (input, init) => {
            const request = new Request(input, init)
            if (request.method === 'POST') {
              forms.push(new URLSearchParams(await request.clone().text()))
            }
            return idp.fetch(request)
          },
        }),
      ],
    })
    expect(oauth.providers).toEqual([
      { id: 'apple', responseMode: 'form_post' },
    ])
    const { secrets, url } = await start(oauth, 'apple')
    expect(url.searchParams.get('response_mode')).toBe('form_post')
    expect(url.searchParams.get('scope')).toBe('name email')

    const parameters = idp.authorize(url, {
      subject: '001234.abcd',
      email: 'ada@privaterelay.appleid.com',
      claims: { email_verified: 'true' },
    })
    parameters.set(
      'user',
      JSON.stringify({
        name: { firstName: 'Ada', lastName: 'Lovelace' },
        email: 'ada@privaterelay.appleid.com',
      })
    )
    const profile = await oauth.callback({
      provider: 'apple',
      redirectUri: redirectUriOf('apple'),
      parameters,
      secrets,
    })

    expect(profile).toMatchObject({
      subject: '001234.abcd',
      email: 'ada@privaterelay.appleid.com',
      emailVerified: true,
      name: 'Ada Lovelace',
    })
    const clientSecret = forms[0]!.get('client_secret')!
    expect(forms[0]!.get('client_id')).toBe('com.example.notes.web')
    expect(decodeProtectedHeader(clientSecret)).toEqual({
      alg: 'ES256',
      kid: 'F6G7H8I9J0',
    })
    const { payload } = await jwtVerify(clientSecret, publicKey, {
      issuer: 'A1B2C3D4E5',
      subject: 'com.example.notes.web',
      audience: 'https://appleid.apple.com',
    })
    expect(payload.iat).toBe(NOW.getTime() / 1000)
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(300)
  })
})

describe('createMicrosoftProvider()', () => {
  const TID = '72f988bf-86f1-41af-91ab-2d7cd011db47'
  const MS = 'https://login.microsoftonline.com'

  const stubMicrosoft = async (claims: (nonce: string) => object) => {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    let nonce = ''
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      switch (request.url) {
        case `${MS}/common/v2.0/.well-known/openid-configuration`:
          return Response.json({
            issuer: `${MS}/{tenantid}/v2.0`,
            authorization_endpoint: `${MS}/common/oauth2/v2.0/authorize`,
            token_endpoint: `${MS}/common/oauth2/v2.0/token`,
            jwks_uri: `${MS}/common/discovery/v2.0/keys`,
            id_token_signing_alg_values_supported: ['RS256'],
            token_endpoint_auth_methods_supported: [
              'client_secret_post',
              'client_secret_basic',
            ],
          })
        case `${MS}/common/discovery/v2.0/keys`:
          return Response.json({
            keys: [{ ...(await exportJWK(publicKey)), kid: 'k1' }],
          })
        case `${MS}/common/oauth2/v2.0/token`: {
          const now = Math.floor(Date.now() / 1000)
          const idToken = await new SignJWT({ ...claims(nonce) })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setAudience('ms-app')
            .setSubject('ms-subject')
            .setIssuedAt(now)
            .setExpirationTime(now + 300)
            .sign(privateKey)
          return Response.json({
            access_token: 'ms-token',
            token_type: 'Bearer',
            id_token: idToken,
          })
        }
      }
      return new Response('Not found', { status: 404 })
    }
    const oauth = createOAuth({
      redirectBaseUrl: BASE_URL,
      providers: [
        createMicrosoftProvider({
          clientId: 'ms-app',
          clientSecret: 'ms-secret',
          fetch,
        }),
      ],
    })
    const { secrets, url } = await start(oauth, 'microsoft')
    nonce = url.searchParams.get('nonce')!
    return oauth.callback({
      provider: 'microsoft',
      redirectUri: redirectUriOf('microsoft'),
      parameters: new URLSearchParams({ code: 'c', state: secrets.state }),
      secrets,
    })
  }

  it('checks the issuer of the tenant of the ID token', async () => {
    const profile = await stubMicrosoft((nonce) => ({
      iss: `${MS}/${TID}/v2.0`,
      tid: TID,
      nonce,
      email: 'Ada@Contoso.com',
      xms_edov: true,
    }))
    expect(profile).toMatchObject({
      subject: 'ms-subject',
      email: 'ada@contoso.com',
      emailVerified: true,
    })
  })

  it('rejects an issuer of another tenant', async () => {
    const error = await failure(
      stubMicrosoft((nonce) => ({
        iss: `${MS}/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0`,
        tid: TID,
        nonce,
      }))
    )
    expect(error.code).toBe('OAUTH_FAILED')
  })

  it('marks an address unverified without xms_edov', async () => {
    const profile = await stubMicrosoft((nonce) => ({
      iss: `${MS}/${TID}/v2.0`,
      tid: TID,
      nonce,
      email: 'ada@contoso.com',
    }))
    expect(profile).toMatchObject({
      email: 'ada@contoso.com',
      emailVerified: false,
    })
  })
})

describe('createOAuth2Provider()', () => {
  it('reads the profile with the given function', async () => {
    const fetch: typeof globalThis.fetch = async (input) =>
      String(input) === 'https://auth.example.org/token'
        ? Response.json({ access_token: 'at', token_type: 'bearer' })
        : Response.json({ id: 7, mail: 'Grace@Example.org' })
    const oauth = createOAuth({
      redirectBaseUrl: BASE_URL,
      providers: [
        createOAuth2Provider({
          id: 'example',
          authorizationEndpoint: 'https://auth.example.org/authorize',
          tokenEndpoint: 'https://auth.example.org/token',
          clientId: 'c',
          scopes: ['profile'],
          fetch,
          profile: async ({ accessToken, fetch: request }) => {
            const user = (await (
              await request('https://api.example.org/me', {
                headers: { authorization: `Bearer ${accessToken}` },
              })
            ).json()) as { id: number; mail: string }
            return { subject: String(user.id), email: user.mail }
          },
        }),
      ],
    })
    const { secrets } = await start(oauth, 'example')
    const profile = await oauth.callback({
      provider: 'example',
      redirectUri: redirectUriOf('example'),
      parameters: new URLSearchParams({ code: 'c', state: secrets.state }),
      secrets,
    })
    expect(profile).toMatchObject({
      subject: '7',
      email: 'grace@example.org',
      emailVerified: false,
    })
  })
})

describe('option validation', () => {
  const google = () =>
    createGoogleProvider({ clientId: 'id', clientSecret: 'secret' })

  it('validates createOAuth()', () => {
    const valid = { redirectBaseUrl: BASE_URL, providers: [google()] }
    expect(
      createOAuth({
        ...valid,
        redirectBaseUrl: 'https://api.example.com/auth/',
      }).options.redirectBaseUrl
    ).toBe(BASE_URL)
    expect(
      createOAuth({ ...valid, redirectBaseUrl: 'http://localhost:3000' })
        .options.redirectBaseUrl
    ).toBe('http://localhost:3000')

    expect(() => createOAuth({ ...valid, providers: [] })).toThrow(
      'createOAuth(): providers must be a non-empty list.'
    )
    expect(() =>
      createOAuth({ ...valid, providers: [google(), google()] })
    ).toThrow('createOAuth(): provider "google" is given twice.')
    expect(() =>
      createOAuth({
        ...valid,
        providers: [{ ...google() }],
      })
    ).toThrow(
      'createOAuth(): providers must be created by the provider factories'
    )
    expect(() =>
      createOAuth({ ...valid, extra: true } as OAuthOptions)
    ).toThrow('createOAuth(): unknown option "extra".')
    for (const redirectBaseUrl of [
      'http://api.example.com/auth',
      'https://api.example.com/auth?x=1',
      'https://api.example.com/auth#x',
      '/auth',
    ]) {
      expect(() => createOAuth({ ...valid, redirectBaseUrl })).toThrow(
        'createOAuth(): redirectBaseUrl must be an https URL'
      )
    }
    expect(() =>
      createOAuth({
        ...valid,
        linking: 'always' as 'explicit',
      })
    ).toThrow('createOAuth(): linking must be "explicit" or "verified_email".')
    expect(() =>
      createOAuth({ ...valid, signUp: 'yes' as unknown as boolean })
    ).toThrow('createOAuth(): signUp must be a boolean.')
  })

  it('validates the provider factories', () => {
    const oidc = {
      id: 'idp',
      issuer: 'https://idp.example.com',
      clientId: 'app',
    }
    expect(() => createOidcProvider({ ...oidc, id: 'Not Valid' })).toThrow(
      'createOidcProvider(): id must be lowercase letters, digits and "-"'
    )
    expect(() =>
      createOidcProvider({ ...oidc, issuer: 'http://idp.example.com' })
    ).toThrow('createOidcProvider(): issuer must be an https URL')
    expect(() => createOidcProvider({ ...oidc, scopes: ['email'] })).toThrow(
      'createOidcProvider(): scopes must include "openid".'
    )
    expect(() => createOidcProvider({ ...oidc, scopes: ['a b'] })).toThrow(
      'createOidcProvider(): scopes must be a non-empty list of scopes'
    )
    expect(() =>
      createGoogleProvider({ clientId: 'id' } as GoogleProviderOptions)
    ).toThrow(
      'createGoogleProvider(): clientSecret must be a non-empty string.'
    )
    expect(() =>
      createGitHubProvider({
        clientId: 'id',
        clientSecret: 's',
        tenant: 'x',
      } as GitHubProviderOptions)
    ).toThrow('createGitHubProvider(): unknown option "tenant".')
    expect(() =>
      createMicrosoftProvider({
        clientId: 'id',
        clientSecret: 's',
        tenant: 'contoso.com',
      })
    ).toThrow('createMicrosoftProvider(): tenant must be "common"')
    expect(
      createMicrosoftProvider({
        clientId: 'id',
        clientSecret: 's',
        tenant: '72f988bf-86f1-41af-91ab-2d7cd011db47',
      }).id
    ).toBe('microsoft')
    const apple = {
      clientId: 'com.example.web',
      teamId: 'A1B2C3D4E5',
      keyId: 'F6G7H8I9J0',
      privateKey: '-----BEGIN PRIVATE KEY-----\n…',
    }
    expect(() => createAppleProvider({ ...apple, teamId: 'team' })).toThrow(
      'createAppleProvider(): teamId must be the 10 characters ID of Apple'
    )
    expect(() => createAppleProvider({ ...apple, privateKey: 'key' })).toThrow(
      'createAppleProvider(): privateKey must be a PKCS#8 PEM key (.p8).'
    )
    expect(() =>
      createOAuth2Provider({
        id: 'x',
        authorizationEndpoint: 'https://a.example/authorize',
        tokenEndpoint: 'https://a.example/token',
        clientId: 'c',
        scopes: ['s'],
        profile: undefined as unknown as () => Promise<{ subject: string }>,
      })
    ).toThrow('createOAuth2Provider(): profile must be a function.')
  })

  it('validates createFakeOidcProvider()', () => {
    expect(() =>
      createFakeOidcProvider({ issuer: 'https://idp.example.com/' })
    ).toThrow('createFakeOidcProvider(): issuer must be an https URL')
  })
})
