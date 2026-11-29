import bcrypt from 'bcryptjs'

/** bcrypt hash format: `$2a$`, `$2b$` or `$2y$`, cost, salt and hash. */
export const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/

/** Longest password bcrypt reads, in UTF-8 bytes. */
const MAX_PASSWORD_BYTES = 72

/**
 * Whether a password exceeds the 72 bytes (UTF-8) read by bcrypt. Check
 * it in the sign-up and password change schemas: `hashPassword()` rejects
 * these passwords instead of silently truncating them.
 *
 * @example
 * password: z.string().min(12).refine((p) => !isPasswordTooLong(p), 'Password too long')
 */
export const isPasswordTooLong = (password: string): boolean =>
  bcrypt.truncates(password)

export interface PasswordHashOptions {
  /** bcrypt cost, from 4 to 31. Defaults to 12. */
  rounds?: number
}

/**
 * Hashes a password with bcrypt, out of an auth service (seeds, scripts).
 * Throws a `RangeError` for passwords longer than 72 bytes (see
 * `isPasswordTooLong()`).
 */
export const generatePasswordHash = async (
  password: string,
  options: PasswordHashOptions = {}
): Promise<string> => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('generatePasswordHash(): options must be an object.')
  }
  for (const key of Object.keys(options)) {
    if (key !== 'rounds') {
      throw new TypeError(`generatePasswordHash(): unknown option "${key}".`)
    }
  }
  const { rounds = 12 } = options
  if (!Number.isInteger(rounds) || rounds < 4 || rounds > 31) {
    throw new RangeError(
      'generatePasswordHash(): rounds must be an integer between 4 and 31.'
    )
  }
  if (isPasswordTooLong(password)) {
    throw new RangeError(
      `Password too long: bcrypt reads ${MAX_PASSWORD_BYTES} bytes at most (UTF-8). Check it with isPasswordTooLong().`
    )
  }
  return bcrypt.hash(password, rounds)
}
