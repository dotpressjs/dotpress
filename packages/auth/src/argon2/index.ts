// argon2id of node:crypto (Node.js 24.7 or later): Node.js only.
/// <reference types="node" />
import * as nodeCrypto from 'node:crypto'
import {
  assertOptions,
  normalizePassword,
  type PasswordHasher,
} from '../password/hasher.js'

/** `crypto.argon2()`, typed here: @types/node 22 does not declare it. */
type Argon2 = (
  algorithm: 'argon2id',
  parameters: {
    message: Uint8Array
    nonce: Uint8Array
    parallelism: number
    tagLength: number
    memory: number
    passes: number
  },
  callback: (error: Error | null, result: Uint8Array) => void
) => void

export interface Argon2idHasherOptions {
  /** Memory, in KiB. Defaults to 19 456 (19 MiB, OWASP). */
  memory?: number
  /** Number of passes. Defaults to 2 (OWASP). */
  iterations?: number
  /** Degree of parallelism. Defaults to 1 (OWASP). */
  parallelism?: number
  /** Length of the hash, in bytes. Defaults to 32. */
  hashLength?: number
  /** Length of the random salt, in bytes. Defaults to 16. */
  saltLength?: number
}

const OPTIONS = [
  'memory',
  'iterations',
  'parallelism',
  'hashLength',
  'saltLength',
] satisfies (keyof Argon2idHasherOptions)[]

/** PHC string of argon2id, version 0x13 (19). */
const PHC =
  /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

/** Base64 without padding, the encoding of the PHC strings. */
const toBase64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/=+$/, '')

const fromBase64 = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0))

const parse = (hash: string) => {
  const match = PHC.exec(hash)
  if (!match) return undefined
  const [, memory, passes, parallelism, salt, tag] = match
  return {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    salt: fromBase64(salt!),
    tag: fromBase64(tag!),
  }
}

const positiveInteger = (name: string, value: number, min: number) => {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(
      `createArgon2idHasher(): ${name} must be an integer of at least ${min}.`
    )
  }
  return value
}

/**
 * argon2id, the first choice of OWASP for password storage, from
 * `node:crypto` (Node.js 24.7 or later): no length limit, no native addon.
 * Hashes are PHC strings (`$argon2id$v=19$m=19456,t=2,p=1$…`), compatible
 * with the other argon2 implementations.
 */
export const createArgon2idHasher = (
  options: Argon2idHasherOptions = {}
): PasswordHasher => {
  assertOptions('createArgon2idHasher()', options, OPTIONS)
  const found: unknown = 'argon2' in nodeCrypto ? nodeCrypto.argon2 : undefined
  if (typeof found !== 'function') {
    throw new Error(
      `createArgon2idHasher(): requires crypto.argon2() of Node.js 24.7 or later (running ${process.version}). Use createBcryptHasher() on older versions.`
    )
  }
  // Its signature is declared above: @types/node 22 does not have it.
  const argon2 = found as Argon2
  const memory = positiveInteger('memory', options.memory ?? 19_456, 8)
  const passes = positiveInteger('iterations', options.iterations ?? 2, 1)
  const parallelism = positiveInteger(
    'parallelism',
    options.parallelism ?? 1,
    1
  )
  const hashLength = positiveInteger('hashLength', options.hashLength ?? 32, 4)
  const saltLength = positiveInteger('saltLength', options.saltLength ?? 16, 8)
  if (memory < 8 * parallelism) {
    throw new RangeError(
      'createArgon2idHasher(): memory must be at least 8 KiB per lane (8 × parallelism).'
    )
  }

  const derive = (
    password: string,
    salt: Uint8Array,
    parameters: { memory: number; passes: number; parallelism: number },
    tagLength: number
  ) =>
    new Promise<Uint8Array>((resolve, reject) => {
      argon2(
        'argon2id',
        {
          message: new TextEncoder().encode(password),
          nonce: salt,
          tagLength,
          ...parameters,
        },
        (error, result) => (error ? reject(error) : resolve(result))
      )
    })

  return {
    id: 'argon2id',
    async hash(password) {
      const salt = nodeCrypto.randomBytes(saltLength)
      const tag = await derive(
        password,
        salt,
        { memory, passes, parallelism },
        hashLength
      )
      return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${toBase64(salt)}$${toBase64(tag)}`
    },
    async verify(password, hash) {
      const parsed = parse(hash)
      if (!parsed) return false
      const tag = await derive(password, parsed.salt, parsed, parsed.tag.length)
      return nodeCrypto.timingSafeEqual(tag, parsed.tag)
    },
    owns: (hash) => PHC.test(hash),
    needsRehash(hash) {
      const parsed = parse(hash)
      return (
        parsed !== undefined &&
        (parsed.memory !== memory ||
          parsed.passes !== passes ||
          parsed.parallelism !== parallelism ||
          parsed.tag.length !== hashLength)
      )
    },
  }
}

export interface HashPasswordOptions {
  /** Defaults to `createArgon2idHasher()`. */
  hasher?: PasswordHasher
}

/**
 * Hashes a password out of an auth service (seeds, scripts), with argon2id
 * by default, after its Unicode normalization (NFC), like the service does.
 */
export const hashPassword = async (
  password: string,
  options: HashPasswordOptions = {}
): Promise<string> => {
  assertOptions('hashPassword()', options, ['hasher'])
  const hasher = options.hasher ?? createArgon2idHasher()
  return hasher.hash(normalizePassword(password))
}
