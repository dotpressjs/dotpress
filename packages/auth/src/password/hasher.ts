import bcrypt from 'bcryptjs'

/**
 * A password hashing algorithm. `createBcryptHasher()` (main entry) and
 * `createArgon2idHasher()` (`@dotpress/auth/argon2`) implement it; an app
 * may implement it for another algorithm, or to verify the hashes of a
 * previous system (`password.legacyHashers`).
 */
export interface PasswordHasher {
  /** Name of the algorithm, in the events: `bcrypt`, `argon2id`… */
  readonly id: string
  /**
   * Hashes a password. Throws a `RangeError` for a password longer than
   * `maxBytes`.
   */
  hash(password: string): Promise<string>
  /** Whether a password matches a hash produced by this hasher. */
  verify(password: string, hash: string): Promise<boolean>
  /** Whether this hasher produced the hash (format check, no verification). */
  owns(hash: string): boolean
  /**
   * Whether a hash of this hasher was produced with other parameters (a
   * lower cost): it is upgraded at the next login.
   */
  needsRehash(hash: string): boolean
  /** Longest password the algorithm reads, in UTF-8 bytes (bcrypt: 72). */
  readonly maxBytes?: number
}

/** Longest password bcrypt reads, in UTF-8 bytes. */
const BCRYPT_MAX_BYTES = 72

/** bcrypt hash format: `$2a$`, `$2b$` or `$2y$`, cost, salt and hash. */
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/

/**
 * Whether a password exceeds the 72 bytes (UTF-8) read by bcrypt. The
 * bcrypt hasher rejects these passwords instead of silently truncating
 * them, and the password policy reports them as `max_length`.
 *
 * @example
 * password: z.string().min(12).refine((p) => !isPasswordTooLong(p), 'Password too long')
 */
export const isPasswordTooLong = (password: string): boolean =>
  bcrypt.truncates(password)

export interface BcryptHasherOptions {
  /**
   * Cost, from 4 to 31. Defaults to 12. Hashes with another cost are
   * upgraded at login.
   */
  rounds?: number
}

/** Throws a `TypeError` for an unknown option of a password function. */
export const assertOptions = (
  name: string,
  options: unknown,
  known: readonly string[]
) => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`${name}: options must be an object.`)
  }
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) {
      throw new TypeError(`${name}: unknown option "${key}".`)
    }
  }
}

/**
 * bcrypt, the default hasher of `createAuth()`. It reads 72 bytes at most:
 * `hash()` throws a `RangeError` for longer passwords.
 */
export const createBcryptHasher = (
  options: BcryptHasherOptions = {}
): PasswordHasher => {
  assertOptions('createBcryptHasher()', options, ['rounds'])
  const { rounds = 12 } = options
  if (!Number.isInteger(rounds) || rounds < 4 || rounds > 31) {
    throw new RangeError(
      'createBcryptHasher(): rounds must be an integer between 4 and 31.'
    )
  }

  const owns = (hash: string) => BCRYPT_HASH.test(hash)
  return {
    id: 'bcrypt',
    maxBytes: BCRYPT_MAX_BYTES,
    async hash(password) {
      if (isPasswordTooLong(password)) {
        throw new RangeError(
          `Password too long: bcrypt reads ${BCRYPT_MAX_BYTES} bytes at most (UTF-8). Check it with isPasswordTooLong().`
        )
      }
      return bcrypt.hash(password, rounds)
    },
    verify: (password, hash) => bcrypt.compare(password, hash),
    owns,
    needsRehash: (hash) => owns(hash) && bcrypt.getRounds(hash) !== rounds,
  }
}

/** Unicode normalization of the passwords, before hashing and checking. */
export const normalizePassword = (password: string) => password.normalize('NFC')

export interface HashPasswordOptions {
  /** Defaults to `createBcryptHasher()`. */
  hasher?: PasswordHasher
}

/**
 * Hashes a password out of an auth service (seeds, scripts), after its
 * Unicode normalization (NFC), like the service does.
 */
export const hashPassword = async (
  password: string,
  options: HashPasswordOptions = {}
): Promise<string> => {
  assertOptions('hashPassword()', options, ['hasher'])
  const hasher = options.hasher ?? createBcryptHasher()
  return hasher.hash(normalizePassword(password))
}
