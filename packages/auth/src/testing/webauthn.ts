import { fromBase64Url, toBase64Url } from '../core/secrets.js'

/** Options of {@link createVirtualAuthenticator}. */
export interface VirtualAuthenticatorOptions {
  /** Relying party ID hashed into the authenticator data. */
  rpId: string
  /** Origin written into the client data. */
  origin: string
  /** Sets the UV (user verified) flag. Defaults to `true`. */
  userVerification?: boolean
  /** Sets the BE/BS flags (synced passkey). Defaults to `false` (device-bound). */
  backedUp?: boolean
}

/** The fields of the registration options the virtual authenticator reads. */
export interface VirtualCreationOptions {
  challenge: string
  rp: { id?: string }
  /** User handle, base64url. */
  user: { id: string }
}

/** The fields of the authentication options the virtual authenticator reads. */
export interface VirtualRequestOptions {
  challenge: string
  rpId?: string
  allowCredentials?: readonly { id: string }[]
}

/** Overrides of one assertion, to forge invalid responses. */
export interface VirtualAssertionInput {
  /** Credential to use. Defaults to the first allowed one, else the first held. */
  credentialId?: string
  origin?: string
  rpId?: string
  userVerification?: boolean
}

/** A registration response, shaped as `RegistrationResponseJSON` of `@simplewebauthn`. */
export interface VirtualRegistrationResponse {
  id: string
  rawId: string
  type: 'public-key'
  clientExtensionResults: Record<string, never>
  authenticatorAttachment: 'platform'
  response: {
    clientDataJSON: string
    attestationObject: string
    authenticatorData: string
    transports: string[]
    publicKeyAlgorithm: number
    publicKey: string
  }
}

/** An authentication response, shaped as `AuthenticationResponseJSON` of `@simplewebauthn`. */
export interface VirtualAuthenticationResponse {
  id: string
  rawId: string
  type: 'public-key'
  clientExtensionResults: Record<string, never>
  authenticatorAttachment: 'platform'
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle: string
  }
}

/** A credential held by the virtual authenticator. */
export interface VirtualCredential {
  /** Credential ID, base64url. */
  id: string
  /** User handle, base64url. */
  userHandle: string
  /** Signature counter of the last operation. */
  counter: number
}

/** A software WebAuthn authenticator for tests. */
export interface VirtualAuthenticator {
  /** Creates a credential, as `navigator.credentials.create()`. */
  createCredential(
    options: VirtualCreationOptions
  ): Promise<VirtualRegistrationResponse>
  /** Signs an assertion, as `navigator.credentials.get()`. */
  getAssertion(
    options: VirtualRequestOptions,
    input?: VirtualAssertionInput
  ): Promise<VirtualAuthenticationResponse>
  /** Sets the counter of a credential: the next assertion uses `counter + 1`. */
  setCounter(credentialId: string, counter: number): void
  /** The credentials held, oldest first. */
  readonly credentials: readonly VirtualCredential[]
}

type CborValue = number | string | Uint8Array | CborMap
type CborMap = Map<number | string, CborValue>

const cborHead = (major: number, length: number): number[] => {
  if (length < 24) return [(major << 5) | length]
  if (length < 0x100) return [(major << 5) | 24, length]
  if (length < 0x1_0000) return [(major << 5) | 25, length >> 8, length & 0xff]
  return [
    (major << 5) | 26,
    (length >>> 24) & 0xff,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  ]
}

/** Minimal CBOR encoder: integers, text, byte strings and maps. */
const encodeCbor = (value: CborValue): number[] => {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value)
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value)
    return [...cborHead(3, bytes.length), ...bytes]
  }
  if (value instanceof Uint8Array) {
    return [...cborHead(2, value.length), ...value]
  }
  const out = cborHead(5, value.size)
  for (const [key, item] of value)
    out.push(...encodeCbor(key), ...encodeCbor(item))
  return out
}

const concat = (...parts: (Uint8Array | number[])[]) => {
  const out = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0)
  )
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const sha256Bytes = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))

const uint32 = (value: number) => [
  (value >>> 24) & 0xff,
  (value >> 16) & 0xff,
  (value >> 8) & 0xff,
  value & 0xff,
]

/** An unsigned big-endian integer as an ASN.1 DER INTEGER. */
const derInteger = (bytes: Uint8Array) => {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  const trimmed = bytes.subarray(start)
  const body = trimmed[0]! & 0x80 ? concat([0], trimmed) : trimmed
  return concat([0x02, body.length], body)
}

/** A raw `r || s` ECDSA P-256 signature as ASN.1 DER. */
const rawToDer = (raw: Uint8Array) => {
  const sequence = concat(
    derInteger(raw.subarray(0, 32)),
    derInteger(raw.subarray(32))
  )
  return concat([0x30, sequence.length], sequence)
}

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_BE = 0x08
const FLAG_BS = 0x10
const FLAG_AT = 0x40

interface HeldCredential extends VirtualCredential {
  rawId: Uint8Array
  privateKey: CryptoKey
}

/**
 * Creates a software WebAuthn authenticator: ECDSA P-256 credentials with a
 * `none` attestation, verifiable by `@simplewebauthn/server`. It runs on Web
 * Crypto only.
 *
 * @example
 * ```ts
 * const authenticator = createVirtualAuthenticator({
 *   rpId: 'example.com',
 *   origin: 'https://example.com',
 * })
 * const registration = await authenticator.createCredential(creationOptions)
 * const assertion = await authenticator.getAssertion(requestOptions)
 * ```
 */
export const createVirtualAuthenticator = (
  options: VirtualAuthenticatorOptions
): VirtualAuthenticator => {
  const held: HeldCredential[] = []
  const userVerification = options.userVerification ?? true
  const backedUp = options.backedUp ?? false

  const flags = (uv: boolean) =>
    FLAG_UP | (uv ? FLAG_UV : 0) | (backedUp ? FLAG_BE | FLAG_BS : 0)

  const clientData = (type: string, challenge: string, origin: string) =>
    new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin, crossOrigin: false })
    )
  return {
    async createCredential(creation) {
      const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      )
      const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
      const x = fromBase64Url(jwk.x!)
      const y = fromBase64Url(jwk.y!)
      const coseKey: CborMap = new Map<number, CborValue>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, x],
        [-3, y],
      ])
      const rawId = crypto.getRandomValues(new Uint8Array(32))
      const authData = concat(
        await sha256Bytes(
          new TextEncoder().encode(creation.rp.id ?? options.rpId)
        ),
        [flags(userVerification) | FLAG_AT],
        uint32(0),
        new Uint8Array(16),
        [rawId.length >> 8, rawId.length & 0xff],
        rawId,
        encodeCbor(coseKey)
      )
      const attestationObject = new Uint8Array(
        encodeCbor(
          new Map<string, CborValue>([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', authData],
          ])
        )
      )
      const spki = new Uint8Array(
        await crypto.subtle.exportKey('spki', keyPair.publicKey)
      )
      const id = toBase64Url(rawId)
      held.push({
        id,
        rawId,
        userHandle: creation.user.id,
        counter: 0,
        privateKey: keyPair.privateKey,
      })
      return {
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
        response: {
          clientDataJSON: toBase64Url(
            clientData('webauthn.create', creation.challenge, options.origin)
          ),
          attestationObject: toBase64Url(attestationObject),
          authenticatorData: toBase64Url(authData),
          transports: ['internal'],
          publicKeyAlgorithm: -7,
          publicKey: toBase64Url(spki),
        },
      }
    },

    async getAssertion(request, input = {}) {
      const allowed = new Set(request.allowCredentials?.map((item) => item.id))
      const credential = input.credentialId
        ? held.find((item) => item.id === input.credentialId)
        : (held.find((item) => allowed.has(item.id)) ?? held[0])
      if (!credential) throw new Error('No matching virtual credential')
      credential.counter += 1
      const authData = concat(
        await sha256Bytes(
          new TextEncoder().encode(input.rpId ?? request.rpId ?? options.rpId)
        ),
        [flags(input.userVerification ?? userVerification)],
        uint32(credential.counter)
      )
      const clientDataJSON = clientData(
        'webauthn.get',
        request.challenge,
        input.origin ?? options.origin
      )
      const signed = concat(authData, await sha256Bytes(clientDataJSON))
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          credential.privateKey,
          signed
        )
      )
      return {
        id: credential.id,
        rawId: credential.id,
        type: 'public-key',
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
        response: {
          clientDataJSON: toBase64Url(clientDataJSON),
          authenticatorData: toBase64Url(authData),
          signature: toBase64Url(rawToDer(raw)),
          userHandle: credential.userHandle,
        },
      }
    },

    setCounter(credentialId, counter) {
      const credential = held.find((item) => item.id === credentialId)
      if (!credential) throw new Error('Unknown virtual credential')
      credential.counter = counter
    },

    get credentials() {
      return held.map(({ id, userHandle, counter }) => ({
        id,
        userHandle,
        counter,
      }))
    },
  }
}
