import { toHex } from '../core/secrets.js'
import { normalizePassword, type PasswordHasher } from './hasher.js'
import {
  checkPassword,
  type PasswordCheck,
  type PasswordIdentifiers,
  type ResolvedPasswordPolicy,
} from './policy.js'

/** Password functions of an auth service (`auth.passwords`). */
export interface PasswordService {
  /**
   * Hashes a password with the active hasher, after its Unicode
   * normalization (NFC). Throws a `RangeError` beyond the length the
   * hasher reads (bcrypt: 72 bytes); `check()` reports it first.
   */
  hash(password: string): Promise<string>
  /**
   * Verifies a password against a hash of the active hasher or of a legacy
   * one. Without a hash of a known format (unknown user, account without
   * password), it compares the password with a dummy hash and returns
   * `false`. Each case runs the same number of hash verifications: the
   * answer takes the same time, and does not reveal whether the account
   * exists.
   */
  verify(password: string, hash: string | null | undefined): Promise<boolean>
  /**
   * Whether a hash comes from a legacy hasher, or from the active one with
   * other parameters: hash the password again after verifying it.
   */
  needsRehash(hash: string): boolean
  /** Checks a password chosen by a user against the password policy. */
  check(
    password: string,
    identifiers?: PasswordIdentifiers
  ): Promise<PasswordCheck>
}

export interface ResolvedPasswordOptions {
  hasher: PasswordHasher
  legacyHashers: readonly PasswordHasher[]
  policy: ResolvedPasswordPolicy
  changeRequiresMfa: boolean
}

export interface InternalPasswordService extends PasswordService {
  /** Computes the dummy hash, so that the first unknown login is not faster. */
  prepare(): Promise<void>
  /**
   * New hash of a verified password when its hash needs one, or
   * `undefined`. A password the active hasher cannot read whole (a bcrypt
   * password over 72 bytes, hashed before the check) keeps its hash.
   */
  rehash(
    password: string,
    hash: string
  ): Promise<{ hash: string; from: string; to: string } | undefined>
}

export const createPasswordService = (
  options: ResolvedPasswordOptions
): InternalPasswordService => {
  const { hasher, legacyHashers, policy } = options
  const hashers = [hasher, ...legacyHashers]
  const ownerOf = (hash: string) => hashers.find((item) => item.owns(hash))

  let dummyHash: Promise<string> | undefined
  /** Hash of a random password, with the active hasher. */
  const getDummyHash = () => {
    dummyHash ??= hasher.hash(toHex(crypto.getRandomValues(new Uint8Array(16))))
    return dummyHash
  }

  const fits = (password: string) =>
    hasher.maxBytes === undefined ||
    new TextEncoder().encode(password).length <= hasher.maxBytes

  return {
    hash: (password) => hasher.hash(normalizePassword(password)),

    async verify(password, hash) {
      const normalized = normalizePassword(password)
      // A password changed by its normalization is also checked as typed:
      // hashes of passwords stored before their normalization.
      const raw = normalized !== password
      const owner = typeof hash === 'string' ? ownerOf(hash) : undefined
      if (!owner || typeof hash !== 'string') {
        const dummy = await getDummyHash()
        await hasher.verify(normalized, dummy)
        if (raw) await hasher.verify(password, dummy)
        return false
      }
      const matches = await owner.verify(normalized, hash)
      const matchesRaw = raw && (await owner.verify(password, hash))
      return matches || matchesRaw
    },

    needsRehash(hash) {
      const owner = ownerOf(hash)
      return (
        owner !== undefined && (owner !== hasher || hasher.needsRehash(hash))
      )
    },

    check: (password, identifiers) =>
      checkPassword(policy, hasher, normalizePassword(password), identifiers),

    async prepare() {
      await getDummyHash()
    },

    async rehash(password, hash) {
      const owner = ownerOf(hash)
      if (!owner || (owner === hasher && !hasher.needsRehash(hash))) return
      const normalized = normalizePassword(password)
      if (!fits(normalized)) return
      return {
        hash: await hasher.hash(normalized),
        from: owner.id,
        to: hasher.id,
      }
    },
  }
}
