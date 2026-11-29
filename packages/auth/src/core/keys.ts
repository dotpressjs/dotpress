import {
  CompactSign,
  calculateJwkThumbprint,
  compactVerify,
  decodeProtectedHeader,
  errors,
  exportJWK,
  importPKCS8,
  importSPKI,
  type JWK,
} from 'jose'
import type { ResolvedAuthOptions } from '../types.js'

export const ALGORITHM = 'RS256'

const PKCS1_PUBLIC_KEY_ERROR =
  'PKCS#1 keys ("BEGIN RSA PUBLIC KEY") are not supported, use SPKI ("BEGIN PUBLIC KEY"). Convert it with: openssl rsa -RSAPublicKey_in -in public.pem -pubout -out public.spki.pem'

/** Public key accepted to verify tokens. */
export interface VerificationKey {
  kid: string
  key: CryptoKey
  jwk: JWK
}

/** Keys imported from the `keys` setting. */
export interface ImportedKeys {
  signingKey: CryptoKey
  /** `kid` of the active key. */
  kid: string
  /** The active key first, then the additional keys. */
  verificationKeys: VerificationKey[]
}

const loadKey = async (kind: string, load: () => Promise<CryptoKey>) => {
  try {
    return await load()
  } catch (error) {
    throw new TypeError(
      `createAuth(): keys.${kind} must be an RSA PEM key (${(error as Error).message}).`,
      { cause: error }
    )
  }
}

const loadPublicKey = async (
  kind: string,
  pem: string,
  kid: string | undefined
): Promise<VerificationKey> => {
  if (pem.includes('BEGIN RSA PUBLIC KEY')) {
    throw new TypeError(`createAuth(): keys.${kind}: ${PKCS1_PUBLIC_KEY_ERROR}`)
  }
  const key = await loadKey(kind, () =>
    importSPKI(pem, ALGORITHM, { extractable: true })
  )
  const { kty, n, e } = await exportJWK(key)
  const jwk: JWK = { kty, n, e }
  return { kid: kid ?? (await calculateJwkThumbprint(jwk)), key, jwk }
}

/**
 * Imports the key pair and the additional public keys. Fails with an
 * explicit message on invalid keys.
 */
export const importKeys = async ({
  privateKey,
  publicKey,
  kid,
  additionalPublicKeys = [],
}: ResolvedAuthOptions['keys']): Promise<ImportedKeys> => {
  if (privateKey.includes('BEGIN RSA PRIVATE KEY')) {
    throw new TypeError(
      'createAuth(): keys.privateKey: PKCS#1 keys ("BEGIN RSA PRIVATE KEY") are not supported, use PKCS#8 ("BEGIN PRIVATE KEY"). Convert it with: openssl pkcs8 -topk8 -nocrypt -in private.pem -out private.pkcs8.pem'
    )
  }

  const signingKey = await loadKey('privateKey', () =>
    importPKCS8(privateKey, ALGORITHM)
  )
  const active = await loadPublicKey('publicKey', publicKey, kid)

  // A public key that does not match the private key would reject every
  // token: fail at startup instead.
  try {
    const probe = await new CompactSign(new Uint8Array([1]))
      .setProtectedHeader({ alg: ALGORITHM })
      .sign(signingKey)
    await compactVerify(probe, active.key)
  } catch (error) {
    throw new TypeError(
      'createAuth(): keys.publicKey does not match keys.privateKey.',
      { cause: error }
    )
  }

  const verificationKeys = [active]
  for (const [index, entry] of additionalPublicKeys.entries()) {
    const { publicKey: pem, kid: entryKid } =
      typeof entry === 'string' ? { publicKey: entry, kid: undefined } : entry
    const loaded = await loadPublicKey(
      `additionalPublicKeys[${index}]`,
      pem,
      entryKid
    )
    const existing = verificationKeys.find((item) => item.kid === loaded.kid)
    if (!existing) {
      verificationKeys.push(loaded)
    } else if (
      existing.jwk.n !== loaded.jwk.n ||
      existing.jwk.e !== loaded.jwk.e
    ) {
      throw new TypeError(
        `createAuth(): keys: kid "${loaded.kid}" is used by several keys.`
      )
    }
  }

  return { signingKey, kid: active.kid, verificationKeys }
}

/**
 * Verifies a token with the key designated by its `kid` header, chosen
 * among the configured keys only. Tokens without `kid` (issued by V1) are
 * tried with every key.
 */
export const verifyWithKeys = async <T>(
  token: string,
  verificationKeys: readonly VerificationKey[],
  verify: (key: CryptoKey) => Promise<T>
): Promise<T> => {
  const { kid } = decodeProtectedHeader(token)
  const candidates =
    kid === undefined
      ? verificationKeys
      : verificationKeys.filter((item) => item.kid === kid)
  if (candidates.length === 0) {
    throw new errors.JWKSNoMatchingKey(`Unknown key id: ${String(kid)}`)
  }

  let lastError: unknown
  for (const candidate of candidates) {
    try {
      return await verify(candidate.key)
    } catch (error) {
      // Only a signature mismatch means another key may match.
      if (!(error instanceof errors.JWSSignatureVerificationFailed)) throw error
      lastError = error
    }
  }
  throw lastError
}
