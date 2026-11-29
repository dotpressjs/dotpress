import { generateKeyPairSync } from 'node:crypto'
import type { KeyPairOptions, SecretKey } from '@dotpress/auth'

type Env = Record<string, string | undefined>

/** The settings of the server, read from the environment. */
export interface Config {
  port: number
  /** Public URL of the API: `iss` of the tokens, base of the callbacks. */
  apiUrl: string
  /** URL of the front-end: links of the emails, redirects, passkey origin. */
  appUrl: string
  /** SQLite file, created at startup. */
  databasePath: string
  /** RSA key pair signing the access tokens. */
  keys: KeyPairOptions
  /** Encrypts the TOTP secrets and the state of the OAuth and SSO flows. */
  secretKey: SecretKey
  /** Domain of the passkeys: the host of the front-end, or a parent domain. */
  rpId: string
  google: { clientId: string; clientSecret: string } | undefined
  github: { clientId: string; clientSecret: string } | undefined
  /** An administrator account created at startup, to try impersonation. */
  admin: { email: string; password: string } | undefined
  /** Development defaults used instead of missing settings. */
  warnings: string[]
}

/**
 * Generates an RSA key pair, PEM encoded as `@dotpress/auth` expects it:
 * PKCS#8 private key, SPKI public key. Same as:
 *
 *   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out private.pem
 *   openssl pkey -in private.pem -pubout -out public.pem
 */
export const generateKeys = (): KeyPairOptions => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { privateKey, publicKey }
}

/** Development only: a known key, refused in production. */
const DEV_SECRET_KEY: SecretKey = {
  id: 'dev',
  key: Buffer.alloc(32, 'development').toString('base64'),
}

/** A client id and secret pair, when both are set. */
const client = (
  clientId: string | undefined,
  clientSecret: string | undefined
) => (clientId && clientSecret ? { clientId, clientSecret } : undefined)

/**
 * The settings, from the environment. Without `NODE_ENV=production`, the
 * missing keys get development defaults (see `warnings`); in production,
 * they are required.
 */
export const loadConfig = (env: Env = process.env): Config => {
  const production = env.NODE_ENV === 'production'
  const warnings: string[] = []
  const port = Number(env.PORT ?? 3000)
  const appUrl = env.APP_URL ?? 'http://localhost:5173'

  // Platforms storing a PEM in one line escape its line breaks.
  const pem = (value: string) => value.replaceAll('\\n', '\n')
  let keys: KeyPairOptions
  if (env.JWT_PRIVATE_KEY && env.JWT_PUBLIC_KEY) {
    keys = {
      privateKey: pem(env.JWT_PRIVATE_KEY),
      publicKey: pem(env.JWT_PUBLIC_KEY),
    }
  } else if (production) {
    throw new Error('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required.')
  } else {
    keys = generateKeys()
    warnings.push(
      'JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are not set: a temporary key pair signs the tokens, which stop working at restart.'
    )
  }

  let secretKey = DEV_SECRET_KEY
  if (env.AUTH_SECRET_KEY) {
    secretKey = { id: env.AUTH_SECRET_KEY_ID ?? '1', key: env.AUTH_SECRET_KEY }
  } else if (production) {
    throw new Error('AUTH_SECRET_KEY is required.')
  } else {
    warnings.push(
      'AUTH_SECRET_KEY is not set: a development key encrypts the secrets.'
    )
  }

  return {
    port,
    apiUrl: env.API_URL ?? `http://localhost:${port}`,
    appUrl,
    databasePath: env.DATABASE_PATH ?? 'data/saas-auth.db',
    keys,
    secretKey,
    rpId: env.PASSKEY_RP_ID ?? new URL(appUrl).hostname,
    google: client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET),
    github: client(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET),
    admin: env.ADMIN_PASSWORD
      ? {
          email: env.ADMIN_EMAIL ?? 'admin@example.com',
          password: env.ADMIN_PASSWORD,
        }
      : undefined,
    warnings,
  }
}
