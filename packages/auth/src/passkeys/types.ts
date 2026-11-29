import type { Duration } from '@dotpress/core'

/** How an authenticator keeps a passkey: on one device, or synced. */
export type PasskeyDeviceType = 'singleDevice' | 'multiDevice'

/** A passkey (WebAuthn credential) of a user. */
export interface StoredPasskey {
  id: string
  userId: string
  /** Credential ID, base64url. Unique. */
  credentialId: string
  /** COSE public key, base64url. */
  publicKey: string
  /** Signature counter; `0` for the authenticators without counter. */
  counter: number
  /** Transports reported at registration (`internal`, `hybrid`, `usb`…). */
  transports: string[]
  deviceType: PasskeyDeviceType
  /** Synced to a cloud account (iCloud Keychain, Google Password Manager…). */
  backedUp: boolean
  /** Name chosen by the user: "MacBook", "YubiKey"… */
  name: string
  /** Authenticator model (AAGUID), or the zero AAGUID. */
  aaguid: string
  createdAt: Date
  lastUsedAt: Date | null
}

export type NewPasskey = Omit<StoredPasskey, 'id' | 'createdAt' | 'lastUsedAt'>

/** Optional store of the passkeys (`dataProvider.passkeys`). */
export interface PasskeyStore {
  /** Passkeys of a user, oldest first. */
  list(userId: string): Promise<StoredPasskey[]>
  findByCredentialId(credentialId: string): Promise<StoredPasskey | undefined>
  /**
   * Stores a passkey. Atomic: `'taken'` for a credential ID already stored
   * (unique constraint).
   */
  create(input: NewPasskey): Promise<{ id: string } | 'taken'>
  /** Records a login with the passkey. */
  updateUsage(
    id: string,
    input: { counter: number; lastUsedAt: Date; backedUp: boolean }
  ): Promise<void>
  rename(id: string, name: string): Promise<void>
  delete(id: string): Promise<void>
}

export interface PasskeysOptions {
  /** Name of the app, shown by the authenticators. */
  rpName: string
  /** Domain the passkeys belong to: `example.com` covers its subdomains. */
  rpId: string
  /** Origins of the pages that use the passkeys: `https://app.example.com`. */
  origins: readonly string[]
  /**
   * `'required'` (default): the authenticator checks the user (biometrics,
   * PIN), and a passkey counts as two factors. `'preferred'`: a passkey
   * without user verification counts as one.
   */
  userVerification?: 'required' | 'preferred'
  /** Discoverable credentials, for the login without username. Defaults to `'required'`. */
  residentKey?: 'required' | 'preferred' | 'discouraged'
  /** Attestation asked at registration. Defaults to `'none'`. */
  attestation?: 'none' | 'direct'
  /** Passkeys per user. Defaults to `10`. */
  maxPerUser?: number
  /**
   * Login with a passkey, without password (`/auth/passkeys/login`).
   * Defaults to `true`; `false` keeps the passkeys for the second factor
   * and the step-up.
   */
  passwordless?: boolean
  /** Lifetime of a challenge. Defaults to `'5m'`. */
  challengeTtl?: Duration
}

export interface ResolvedPasskeysOptions {
  rpName: string
  rpId: string
  origins: readonly string[]
  userVerification: 'required' | 'preferred'
  residentKey: 'required' | 'preferred' | 'discouraged'
  attestation: 'none' | 'direct'
  maxPerUser: number
  passwordless: boolean
  /** Seconds. */
  challengeTtl: number
}

/** WebAuthn JSON: options for the browser, or a response of the browser. */
export type WebAuthnJson = Record<string, unknown>

/** A credential the browser lists: its ID and transports. */
export interface PasskeyDescriptor {
  id: string
  transports: string[]
}

/** A verified registration response. */
export interface VerifiedPasskeyRegistration {
  credentialId: string
  publicKey: string
  counter: number
  transports: string[]
  deviceType: PasskeyDeviceType
  backedUp: boolean
  aaguid: string
  userVerified: boolean
}

/** A verified authentication response. */
export interface VerifiedPasskeyAssertion {
  /** Counter of the response; the counter rule is applied by the auth. */
  counter: number
  userVerified: boolean
  backedUp: boolean
  deviceType: PasskeyDeviceType
}

/**
 * The WebAuthn verifier of `passkeys`, created by `createPasskeys()` of
 * `@dotpress/auth/passkeys`. The auth stores the challenges and the
 * passkeys; the verifier builds the options and checks the responses.
 */
export interface PasskeysFeature {
  readonly options: ResolvedPasskeysOptions
  registrationOptions(input: {
    challenge: string
    userId: string
    userName: string
    exclude: readonly PasskeyDescriptor[]
  }): Promise<WebAuthnJson>
  /** The registration, or `undefined` for an invalid response. */
  verifyRegistration(input: {
    response: unknown
    challenge: string
  }): Promise<VerifiedPasskeyRegistration | undefined>
  authenticationOptions(input: {
    challenge: string
    allow: readonly PasskeyDescriptor[]
  }): Promise<WebAuthnJson>
  /** The assertion, or `undefined` for an invalid response. */
  verifyAuthentication(input: {
    response: unknown
    challenge: string
    passkey: StoredPasskey
  }): Promise<VerifiedPasskeyAssertion | undefined>
}
