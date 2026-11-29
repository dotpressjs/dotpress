import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type PublicKeyCredentialCreationOptionsJSON,
  type VerifiedRegistrationResponse,
  type WebAuthnCredential,
} from '@simplewebauthn/server'
import { describe, expect, it } from 'vitest'
import {
  createVirtualAuthenticator,
  type VirtualAssertionInput,
  type VirtualAuthenticator,
} from '../src/testing/webauthn.js'

interface Registered {
  authenticator: VirtualAuthenticator
  options: PublicKeyCredentialCreationOptionsJSON
  verification: VerifiedRegistrationResponse
  credential: WebAuthnCredential
}

const rpID = 'example.com'
const origin = 'https://example.com'

const register = async (backedUp = false): Promise<Registered> => {
  const authenticator = createVirtualAuthenticator({
    rpId: rpID,
    origin,
    backedUp,
  })
  const options = await generateRegistrationOptions({
    rpName: 'Example',
    rpID,
    userName: 'ada',
  })
  const response = await authenticator.createCredential(options)
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: options.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
  })
  if (!verification.verified) throw new Error('registration failed')
  return {
    authenticator,
    options,
    verification,
    credential: verification.registrationInfo.credential,
  }
}

const authenticate = async (
  setup: Registered,
  input?: VirtualAssertionInput,
  storedCounter = setup.credential.counter,
  requireUserVerification = true
) => {
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials: [{ id: setup.credential.id }],
  })
  const response = await setup.authenticator.getAssertion(options, input)
  return verifyAuthenticationResponse({
    response,
    expectedChallenge: options.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: { ...setup.credential, counter: storedCounter },
    requireUserVerification,
  })
}

describe('createVirtualAuthenticator()', () => {
  it('produces a registration verified by @simplewebauthn/server', async () => {
    const { authenticator, options, verification } = await register()

    expect(verification.registrationInfo).toMatchObject({
      userVerified: true,
      credentialDeviceType: 'singleDevice',
      credentialBackedUp: false,
      fmt: 'none',
    })
    expect(authenticator.credentials).toEqual([
      {
        id: verification.registrationInfo!.credential.id,
        userHandle: options.user.id,
        counter: 0,
      },
    ])
  })

  it('marks a backed-up credential as multi-device', async () => {
    const { verification } = await register(true)

    expect(verification.registrationInfo).toMatchObject({
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: true,
    })
  })

  it('produces an assertion with the counter incremented by one', async () => {
    const setup = await register()

    const first = await authenticate(setup)
    expect(first.verified).toBe(true)
    expect(first.authenticationInfo.newCounter).toBe(1)
    expect(first.authenticationInfo.userVerified).toBe(true)

    const second = await authenticate(setup, undefined, 1)
    expect(second.authenticationInfo.newCounter).toBe(2)
  })

  it('returns the user handle and picks its first credential without allow list', async () => {
    const setup = await register()
    const options = await generateAuthenticationOptions({ rpID })

    const response = await setup.authenticator.getAssertion(options)

    expect(response.id).toBe(setup.credential.id)
    expect(response.response.userHandle).toBe(setup.options.user.id)
  })

  it('fails when setCounter lowers the counter below the stored one', async () => {
    const setup = await register()
    setup.authenticator.setCounter(setup.credential.id, 2)

    await expect(authenticate(setup, undefined, 5)).rejects.toThrow(/counter/i)
  })

  it('fails on an origin mismatch', async () => {
    const setup = await register()

    await expect(
      authenticate(setup, { origin: 'https://evil.example' })
    ).rejects.toThrow(/origin/i)
  })

  it('fails on an rpId mismatch', async () => {
    const setup = await register()

    await expect(authenticate(setup, { rpId: 'evil.example' })).rejects.toThrow(
      /RP ID/i
    )
  })

  it('fails without user verification when it is required', async () => {
    const setup = await register()

    await expect(
      authenticate(setup, { userVerification: false })
    ).rejects.toThrow(/verif/i)
  })
})
