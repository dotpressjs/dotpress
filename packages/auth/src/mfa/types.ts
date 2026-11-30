import type { Duration } from '@dotpress/core'
import type { AccountStatus, AuthAccount, RequestMeta } from '../types.js'

/** Kind of a second factor. */
export type MfaFactorType = 'totp' | 'email' | 'sms'

/** A second factor of a user, verified or pending (enrollment). */
export interface MfaFactor {
  id: string
  userId: string
  type: MfaFactorType
  /** Name chosen by the user: "Phone", "YubiKey"… */
  label: string | null
  /** TOTP secret, sealed with `secrets.keys`; `null` for the other types. */
  secret: string | null
  /** SMS factors. */
  phoneNumber: string | null
  /** The factor offered first at login. One per user. */
  primary: boolean
  /** `null` while the enrollment is not confirmed. */
  verifiedAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
  /** Last TOTP time step used: a code is never accepted twice. */
  lastUsedStep: number | null
}

export interface NewMfaFactor {
  userId: string
  type: MfaFactorType
  label: string | null
  secret: string | null
  phoneNumber: string | null
}

/** Optional store of the second factors (`dataProvider.mfa`). */
export interface MfaStore {
  /** Factors of a user, verified and pending. */
  listFactors(userId: string): Promise<MfaFactor[]>
  /** Stores a pending factor (not verified, not primary). */
  createFactor(factor: NewMfaFactor): Promise<{ factorId: string }>
  /** Confirms an enrollment; `makePrimary` also makes it the primary factor. */
  verifyFactor(
    factorId: string,
    at: Date,
    options: { makePrimary: boolean }
  ): Promise<void>
  /** Makes a factor the primary one of its user. Atomic: one primary per user. */
  setPrimary(userId: string, factorId: string): Promise<void>
  deleteFactor(factorId: string): Promise<void>
  /**
   * Records a use. With `lastUsedStep`, atomic: returns `false` without
   * writing when the stored step is greater or equal (a replayed code).
   */
  touchFactor(
    factorId: string,
    input: { lastUsedAt: Date; lastUsedStep?: number }
  ): Promise<boolean>
  /**
   * Replaces the recovery codes of a user. Each hash is a keyed hash
   * `<keyId>.<hmac>`, never the code.
   */
  replaceRecoveryCodes(
    userId: string,
    codeHashes: readonly string[]
  ): Promise<void>
  /**
   * Marks as used the unused code of the user whose hash is one of
   * `codeHashes` (one per key of `secrets.keys`). Atomic: of two parallel
   * uses, one wins. Returns the unused codes left, or `undefined` when no
   * code matched.
   */
  useRecoveryCode(
    userId: string,
    codeHashes: readonly string[],
    at: Date
  ): Promise<{ remaining: number } | undefined>
  /** Unused recovery codes of a user. */
  countRecoveryCodes(userId: string): Promise<number>
  deleteRecoveryCodes(userId: string): Promise<void>
}

/** A device that skips the second factor of a user until `expiresAt`. */
export interface TrustedDevice {
  id: string
  userId: string
  /** User agent at its creation. */
  label: string
  createdAt: Date
  expiresAt: Date
}

/** Optional store of the trusted devices (`dataProvider.trustedDevices`). */
export interface TrustedDeviceStore {
  /** Stores a device by the SHA-256 of its token. */
  create(input: {
    userId: string
    tokenHash: string
    label: string
    expiresAt: Date
    meta: RequestMeta
  }): Promise<{ id: string }>
  /** A device of the user, neither expired nor revoked. */
  findValid(input: {
    userId: string
    tokenHash: string
    at: Date
  }): Promise<{ id: string } | undefined>
  /** Active devices of a user, newest first. */
  list(userId: string): Promise<TrustedDevice[]>
  /**
   * Revokes a device. Atomic: `true` when it was active; of parallel
   * revocations, one returns `true`.
   */
  revoke(id: string, at: Date): Promise<boolean>
  /**
   * Revokes the active devices of a user, and returns how many were.
   * Atomic: parallel calls count each device once.
   */
  revokeAll(userId: string, at: Date): Promise<number>
}

/** Who must pass a second factor (`mfa.required`). */
export type MfaRequirement =
  | 'when_enrolled'
  | 'always'
  | ((input: {
      userId: string
      account: AuthAccount | undefined
      status: AccountStatus
    }) => boolean | Promise<boolean>)

/** Whether a phone number (E.164) may receive the codes of an SMS factor. */
export type SmsNumberFilter = (
  phoneNumber: string
) => boolean | Promise<boolean>

export interface TotpOptions {
  /** Shown by the authenticator apps: the name of the app. */
  issuer: string
  /** Digits of the codes. Defaults to 6. */
  digits?: 6 | 8
  /** Seconds of a time step. Defaults to 30. */
  period?: number
  /** Steps accepted before and after the current one. Defaults to 1. */
  window?: number
}

export interface MfaOptions {
  /**
   * `'when_enrolled'` (default): users with a verified factor. `'always'`,
   * or a function: users without factor get a code by email (with
   * `mfa.email` and a verified address), or `403 MFA_ENROLLMENT_REQUIRED`.
   */
  required?: MfaRequirement
  /** Authenticator apps (RFC 6238). Needs `secrets.keys`. */
  totp?: TotpOptions
  /** Codes by email. */
  email?: { ttl?: Duration } | boolean
  /**
   * Codes by SMS: `messages.send()` delivers `mfa_code` with `channel:
   * 'sms'`. The enrollment of a number needs a verified address. `allow`:
   * whether a number may be enrolled (country allow-list, carrier
   * lookup); a refused one answers `403 PHONE_NUMBER_NOT_ALLOWED`.
   */
  sms?: { ttl?: Duration; allow?: SmsNumberFilter } | boolean
  /** Single-use codes for a lost device. Needs `secrets.keys`. */
  recoveryCodes?: { count?: number } | boolean
  /** "Remember this device": skips the second factor until its end. */
  trustedDevices?: { ttl?: Duration } | boolean
  /** Factors per user, pending included. Defaults to 5. */
  maxFactors?: number
  /** The second step of a login. Defaults to 10 minutes and 5 attempts. */
  challenge?: { ttl?: Duration; maxAttempts?: number }
}

export interface ResolvedMfaOptions {
  required: MfaRequirement
  totp:
    | { issuer: string; digits: 6 | 8; period: number; window: number }
    | undefined
  /** Lifetime of the codes, in seconds. */
  email: { ttl: number } | undefined
  sms: { ttl: number; allow: SmsNumberFilter | undefined } | undefined
  recoveryCodes: { count: number } | undefined
  trustedDevices: { ttl: number } | undefined
  maxFactors: number
  challenge: { ttl: number; maxAttempts: number }
}

/** A factor offered by a challenge, without its secrets. */
export interface MfaChallengeFactor {
  /** `account-email` for the code by email of a user without factor. */
  id: string
  type: MfaFactorType
  label: string | null
  primary: boolean
  /** Masked address or number: `a***@example.com`, `•••• 42`. */
  hint: string | undefined
}

/** The second step of a login: `POST /auth/mfa/verify` with a code. */
export interface MfaChallenge {
  challengeToken: string
  expiresAt: Date
  factors: MfaChallengeFactor[]
  /** The user has passkeys: `POST /auth/mfa/passkey/options`. */
  passkey: boolean
  /** The user has unused recovery codes. */
  recoveryCode: boolean
}

/** How a second factor is proven. */
export type MfaMethod = MfaFactorType | 'recovery_code' | 'passkey'
