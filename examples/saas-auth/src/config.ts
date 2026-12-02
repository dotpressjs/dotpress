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
  /**
   * Encrypts the TOTP secrets, the state of the OAuth and SSO flows and
   * the client secrets of the SSO connections.
   */
  secretKey: SecretKey
  /** Domain of the passkeys: the host of the front-end, or a parent domain. */
  rpId: string
  /**
   * Addresses (or CIDR ranges) of the reverse proxies in front of the API:
   * their `X-Forwarded-For` header gives the client address. Empty: the
   * address of the connection is the client's.
   */
  trustedProxies: string[]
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

/** Development only: a known key, refused outside development. */
const DEV_SECRET_KEY: SecretKey = {
  id: 'dev',
  key: Buffer.alloc(32, 'development').toString('base64'),
}

/** The SQLite file without `DATABASE_PATH`. */
export const DEFAULT_DATABASE_PATH = 'data/saas-auth.db'

/** A client id and secret pair, when both are set. */
const client = (
  clientId: string | undefined,
  clientSecret: string | undefined
) => (clientId && clientSecret ? { clientId, clientSecret } : undefined)

/** A public URL: https outside development. */
const publicUrl = (
  name: string,
  value: string | undefined,
  fallback: string,
  development: boolean
) => {
  if (value === undefined) {
    if (!development) throw new Error(`${name} is required.`)
    return fallback
  }
  const url = new URL(value)
  if (!development && url.protocol !== 'https:') {
    throw new Error(`${name} must be an https URL.`)
  }
  return value.replace(/\/+$/, '')
}

/**
 * The settings, from the environment. Every key and URL is required,
 * unless `NODE_ENV=development` (`npm run dev`): the missing ones then get
 * development defaults (see `warnings`), and the URLs may use http.
 */
export const loadConfig = (env: Env = process.env): Config => {
  const development = env.NODE_ENV === 'development'
  const warnings: string[] = []
  const port = Number(env.PORT ?? 3000)
  const apiUrl = publicUrl(
    'API_URL',
    env.API_URL,
    `http://localhost:${port}`,
    development
  )
  const appUrl = publicUrl(
    'APP_URL',
    env.APP_URL,
    'http://localhost:5173',
    development
  )

  // Platforms storing a PEM in one line escape its line breaks.
  const pem = (value: string) => value.replaceAll('\\n', '\n')
  let keys: KeyPairOptions
  if (env.JWT_PRIVATE_KEY && env.JWT_PUBLIC_KEY) {
    keys = {
      privateKey: pem(env.JWT_PRIVATE_KEY),
      publicKey: pem(env.JWT_PUBLIC_KEY),
    }
  } else if (!development) {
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
  } else if (!development) {
    throw new Error('AUTH_SECRET_KEY is required.')
  } else {
    warnings.push(
      'AUTH_SECRET_KEY is not set: a public development key encrypts the secrets.'
    )
  }

  return {
    port,
    apiUrl,
    appUrl,
    databasePath: env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH,
    keys,
    secretKey,
    rpId: env.PASSKEY_RP_ID ?? new URL(appUrl).hostname,
    trustedProxies: (env.TRUSTED_PROXIES ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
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
