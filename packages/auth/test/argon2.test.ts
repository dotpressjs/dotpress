import * as nodeCrypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createArgon2idHasher, hashPassword } from '../src/argon2/index.js'
import { createAuth, createBcryptHasher } from '../src/index.js'
import {
  createAuthApp,
  createStore,
  keys,
  login,
  TEST_HASH_ROUNDS,
} from './support.js'

// crypto.argon2() of Node.js 24.7 or later.
const supported = 'argon2' in nodeCrypto

/** Parameters small enough for fast tests. */
const FAST = { memory: 64, iterations: 1, parallelism: 1 }

describe.runIf(supported)('createArgon2idHasher()', () => {
  it('produces PHC strings with the OWASP parameters by default', async () => {
    const hash = await createArgon2idHasher().hash('secret')

    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/
    )
    await expect(hashPassword('secret')).resolves.toMatch(/^\$argon2id\$/)
  })

  it('verifies the hashes of other argon2 implementations', async () => {
    // Reference implementation (argon2 command, phc-winner-argon2).
    const hasher = createArgon2idHasher()
    const vectors = [
      [
        'correct horse battery staple',
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$ISO7kkvFzh19GM8qB7patN3C3Y9HHsjlVTfEZ9T600Y',
      ],
      [
        'pässwörd',
        '$argon2id$v=19$m=12288,t=3,p=2$MDEyMzQ1Njc4OWFiY2RlZg$7KiAaLgaO5ue9LOadd+zicu7Awwljy7tNyMb7YNljcs',
      ],
    ] as const

    for (const [password, hash] of vectors) {
      expect(hasher.owns(hash)).toBe(true)
      await expect(hasher.verify(password, hash)).resolves.toBe(true)
      await expect(hasher.verify(`${password}!`, hash)).resolves.toBe(false)
    }
    // Other parameters than the hasher: upgraded at login.
    expect(hasher.needsRehash(vectors[1][1])).toBe(true)
    expect(hasher.needsRehash(vectors[0][1])).toBe(false)
  })

  it('has no length limit', async () => {
    const hasher = createArgon2idHasher(FAST)
    const long = 'é'.repeat(200)

    const hash = await hasher.hash(long)
    await expect(hasher.verify(long, hash)).resolves.toBe(true)
    await expect(hasher.verify(long.slice(0, -1), hash)).resolves.toBe(false)
    expect(hasher.maxBytes).toBeUndefined()
  })

  it('does not own the hashes of other algorithms', () => {
    const hasher = createArgon2idHasher(FAST)

    for (const hash of [
      '$2b$04$abcdefghijklmnopqrstuuDJ2a3f0aPP6fsIW0xtwzNA6xGhWMSYa',
      '$argon2i$v=19$m=16,t=2,p=1$c29tZXNhbHQ$aGFzaA',
      '$argon2id$v=16$m=16,t=2,p=1$c29tZXNhbHQ$aGFzaA',
    ]) {
      expect(hasher.owns(hash)).toBe(false)
      expect(hasher.needsRehash(hash)).toBe(false)
    }
  })

  it('checks its options', () => {
    expect(() => createArgon2idHasher({ memoryCost: 1 } as never)).toThrow(
      new TypeError('createArgon2idHasher(): unknown option "memoryCost".')
    )
    expect(() => createArgon2idHasher({ iterations: 0 })).toThrow(
      new RangeError(
        'createArgon2idHasher(): iterations must be an integer of at least 1.'
      )
    )
    expect(() => createArgon2idHasher({ memory: 16, parallelism: 4 })).toThrow(
      'memory must be at least 8 KiB per lane'
    )
  })

  it('moves bcrypt hashes to argon2id at login', async () => {
    const hasher = createArgon2idHasher(FAST)
    const { fetch, store, auth } = await createAuthApp({
      settings: {
        password: {
          hasher,
          legacyHashers: [createBcryptHasher({ rounds: TEST_HASH_ROUNDS })],
        },
      },
    })
    const updatePasswordHash = vi.spyOn(store.provider, 'updatePasswordHash')
    const previousHash = store.users.get('u1')!.passwordHash!

    expect((await login(fetch)).res.status).toBe(200)
    const upgraded = store.users.get('u1')!.passwordHash!
    expect(updatePasswordHash).toHaveBeenCalledWith(
      'u1',
      upgraded,
      previousHash
    )
    expect(hasher.owns(upgraded)).toBe(true)
    await expect(auth.passwords.verify('secret', upgraded)).resolves.toBe(true)
    expect((await login(fetch)).res.status).toBe(200)
  })

  it('compares unknown users with a dummy argon2id hash', async () => {
    const hasher = createArgon2idHasher(FAST)
    const verify = vi.spyOn(hasher, 'verify')
    const auth = createAuth({
      keys,
      dataProvider: createStore().provider,
      issuer: 'https://api.example.com',
      password: { hasher },
    })

    await expect(auth.passwords.verify('secret', null)).resolves.toBe(false)
    expect(verify).toHaveBeenCalledWith(
      'secret',
      expect.stringMatching(/^\$argon2id\$/)
    )
  })
})

describe.skipIf(supported)('createArgon2idHasher() before Node.js 24.7', () => {
  it('names the required version', () => {
    expect(() => createArgon2idHasher()).toThrow(
      'requires crypto.argon2() of Node.js 24.7 or later'
    )
  })
})
