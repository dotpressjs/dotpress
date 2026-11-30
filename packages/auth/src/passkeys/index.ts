import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { wholeSeconds } from '../options/assert.js'
import { fromBase64Url, toBase64Url } from '../core/secrets.js'
import type {
  PasskeysFeature,
  PasskeysOptions,
  ResolvedPasskeysOptions,
  WebAuthnJson,
} from './types.js'

export type {
  NewPasskey,
  PasskeyDescriptor,
  PasskeyDeviceType,
  PasskeysFeature,
  PasskeysOptions,
  PasskeyStore,
  ResolvedPasskeysOptions,
  StoredPasskey,
  VerifiedPasskeyAssertion,
  VerifiedPasskeyRegistration,
  WebAuthnJson,
} from './types.js'

const FN = 'createPasskeys()'

const OPTIONS = [
  'rpName',
  'rpId',
  'origins',
  'userVerification',
  'residentKey',
  'attestation',
  'maxPerUser',
  'passwordless',
  'challengeTtl',
] satisfies (keyof PasskeysOptions)[]

const oneOf = <T extends string>(
  label: string,
  value: T | undefined,
  allowed: readonly T[],
  fallback: T
): T => {
  const result = value ?? fallback
  if (!allowed.includes(result)) {
    throw new TypeError(
      `${FN}: ${label} must be ${allowed.map((item) => `"${item}"`).join(', ')}.`
    )
  }
  return result
}

const resolveOptions = (input: PasskeysOptions): ResolvedPasskeysOptions => {
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`${FN}: options must be an object.`)
  }
  for (const key of Object.keys(input)) {
    if (!(OPTIONS as readonly string[]).includes(key)) {
      throw new TypeError(`${FN}: unknown option "${key}".`)
    }
  }
  if (typeof input.rpName !== 'string' || input.rpName === '') {
    throw new TypeError(`${FN}: rpName must be a non-empty string.`)
  }
  if (
    typeof input.rpId !== 'string' ||
    !/^[a-z0-9.-]+$/i.test(input.rpId) ||
    input.rpId.includes('://')
  ) {
    throw new TypeError(
      `${FN}: rpId must be a domain, like "example.com" (no scheme, no port).`
    )
  }
  if (!Array.isArray(input.origins) || input.origins.length === 0) {
    throw new TypeError(`${FN}: origins must be a non-empty list of origins.`)
  }
  for (const origin of input.origins) {
    let url: URL | undefined
    try {
      url = new URL(origin)
    } catch {
      url = undefined
    }
    if (url?.origin !== origin) {
      throw new TypeError(
        `${FN}: origins must be origins, like "https://app.example.com": "${String(origin)}".`
      )
    }
  }
  const maxPerUser = input.maxPerUser ?? 10
  if (!Number.isInteger(maxPerUser) || maxPerUser < 1) {
    throw new RangeError(`${FN}: maxPerUser must be a positive integer.`)
  }
  if (
    input.passwordless !== undefined &&
    typeof input.passwordless !== 'boolean'
  ) {
    throw new TypeError(`${FN}: passwordless must be a boolean.`)
  }
  return {
    rpName: input.rpName,
    rpId: input.rpId,
    origins: [...input.origins],
    userVerification: oneOf(
      'userVerification',
      input.userVerification,
      ['required', 'preferred'],
      'required'
    ),
    residentKey: oneOf(
      'residentKey',
      input.residentKey,
      ['required', 'preferred', 'discouraged'],
      'required'
    ),
    attestation: oneOf(
      'attestation',
      input.attestation,
      ['none', 'direct'],
      'none'
    ),
    maxPerUser,
    passwordless: input.passwordless ?? true,
    challengeTtl: wholeSeconds(
      'challengeTtl',
      input.challengeTtl ?? '5m',
      30,
      FN
    ),
  }
}

const transportsOf = (transports: readonly string[]) => [...transports]

/**
 * The passkeys of `createAuth()`: WebAuthn registration and authentication
 * with `@simplewebauthn/server` (an optional peer dependency of
 * `@dotpress/auth`).
 *
 * @example
 * import { createPasskeys } from '@dotpress/auth/passkeys'
 *
 * const auth = createAuth({
 *   // …
 *   passkeys: createPasskeys({
 *     rpName: 'Notes',
 *     rpId: 'example.com',
 *     origins: ['https://app.example.com'],
 *   }),
 * })
 */
export const createPasskeys = (options: PasskeysOptions): PasskeysFeature => {
  const resolved = resolveOptions(options)
  const { rpId, origins } = resolved
  const requireUserVerification = resolved.userVerification === 'required'

  return {
    options: resolved,

    async registrationOptions({ challenge, userId, userName, exclude }) {
      const json = await generateRegistrationOptions({
        rpName: resolved.rpName,
        rpID: rpId,
        userName,
        userID: new TextEncoder().encode(userId),
        challenge: fromBase64Url(challenge),
        attestationType: resolved.attestation,
        excludeCredentials: exclude.map((passkey) => ({
          id: passkey.id,
          transports: transportsOf(passkey.transports),
        })),
        authenticatorSelection: {
          residentKey: resolved.residentKey,
          userVerification: resolved.userVerification,
        },
      })
      return json as unknown as WebAuthnJson
    },

    async verifyRegistration({ response, challenge }) {
      try {
        const result = await verifyRegistrationResponse({
          response: response as RegistrationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin: [...origins],
          expectedRPID: rpId,
          requireUserVerification,
        })
        if (!result.verified) return undefined
        const info = result.registrationInfo
        return {
          credentialId: info.credential.id,
          publicKey: toBase64Url(info.credential.publicKey),
          counter: info.credential.counter,
          transports: info.credential.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
          aaguid: info.aaguid,
          userVerified: info.userVerified,
        }
      } catch {
        return undefined
      }
    },

    async authenticationOptions({ challenge, allow }) {
      const json = await generateAuthenticationOptions({
        rpID: rpId,
        challenge: fromBase64Url(challenge),
        userVerification: resolved.userVerification,
        allowCredentials: allow.map((passkey) => ({
          id: passkey.id,
          transports: transportsOf(passkey.transports),
        })),
      })
      return json as unknown as WebAuthnJson
    },

    async verifyAuthentication({ response, challenge, passkey }) {
      try {
        // A user handle, when sent, is the `user.id` of the registration
        // of the owner of the credential.
        const { userHandle } =
          (response as Partial<AuthenticationResponseJSON> | null)?.response ??
          {}
        if (
          typeof userHandle === 'string' &&
          userHandle !== toBase64Url(new TextEncoder().encode(passkey.userId))
        ) {
          return undefined
        }
        const result = await verifyAuthenticationResponse({
          response: response as AuthenticationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin: [...origins],
          expectedRPID: rpId,
          // The counter rule belongs to the auth, which reports it
          // (passkey.counter_invalid): the library checks the signature.
          credential: {
            id: passkey.credentialId,
            publicKey: fromBase64Url(passkey.publicKey),
            counter: 0,
            transports: passkey.transports,
          },
          requireUserVerification,
        })
        if (!result.verified) return undefined
        const info = result.authenticationInfo
        return {
          counter: info.newCounter,
          userVerified: info.userVerified,
          backedUp: info.credentialBackedUp,
          deviceType: info.credentialDeviceType,
        }
      } catch {
        return undefined
      }
    },
  }
}
