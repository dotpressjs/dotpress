import type {
  AuthOptions,
  AuthUser,
  ClientOptions,
  KeyPairOptions,
  ResolvedAuthOptions,
  ResolvedSessionOptions,
  SessionOptions,
} from '../types.js'
import { assertKnown, wholeSeconds } from './assert.js'
import { DEFAULT_COOKIE_SETTINGS, resolveCookies } from './cookies.js'
import { resolvePassword } from './password.js'
import { resolveRateLimits } from './rate-limits.js'
import { resolveSecrets } from './secrets.js'

const DEFAULT_IDLE_TIMEOUT = 14 * 24 * 60 * 60

const OPTIONS = [
  'keys',
  'dataProvider',
  'accessTokenTTL',
  'session',
  'issuer',
  'audience',
  'cookies',
  'clients',
  'onLoginFailed',
  'onLoginSuccess',
  'rateLimits',
  'beforeLogin',
  'password',
  'secrets',
  'usernameClaim',
  'refreshTokenReuseInterval',
  'onRefreshTokenReuse',
  'onEvent',
  'getUserRoles',
] satisfies (keyof AuthOptions)[]

const KEY_OPTIONS = [
  'privateKey',
  'publicKey',
  'kid',
  'additionalPublicKeys',
] satisfies (keyof KeyPairOptions)[]

const SESSION_OPTIONS = [
  'idleTimeout',
  'absoluteTimeout',
] satisfies (keyof SessionOptions)[]

const CLIENT_OPTIONS = [
  'allowed',
  'required',
  'isUserRoleAllowed',
  'sessions',
] satisfies (keyof ClientOptions)[]

const defaultUserRoles = (user: AuthUser): readonly string[] => {
  const { roles, role } = user as { roles?: unknown; role?: unknown }
  if (Array.isArray(roles)) {
    return roles.filter((value): value is string => typeof value === 'string')
  }
  return typeof role === 'string' ? [role] : []
}

/** Session lifetimes in seconds; missing keys stay missing. */
const resolveSession = (
  session: SessionOptions | undefined,
  name: string
): Partial<ResolvedSessionOptions> => {
  assertKnown(session, SESSION_OPTIONS, `${name}.`)
  const resolved: Partial<ResolvedSessionOptions> = {}
  for (const key of SESSION_OPTIONS) {
    if (session === undefined || !(key in session)) continue
    const value = session[key]
    // An explicit `absoluteTimeout: undefined` removes the global limit.
    resolved[key] =
      value === undefined ? undefined : wholeSeconds(`${name}.${key}`, value, 1)
  }
  return resolved
}

/** Removed options, and what replaces them. */
const REPLACED_OPTIONS: Readonly<Record<string, string>> = {
  refreshTokenTTLInDays: 'session.idleTimeout',
  passwordHashRounds: 'password.hasher: createBcryptHasher({ rounds })',
  loginThrottle: 'rateLimits: { store, login }',
}

/** Checks the options of `createAuth()` and applies the defaults. */
export const resolveSettings = (settings: AuthOptions): ResolvedAuthOptions => {
  if (typeof settings !== 'object' || settings === null) {
    throw new TypeError('createAuth(): expected an object of options.')
  }
  for (const [option, replacement] of Object.entries(REPLACED_OPTIONS)) {
    if (option in settings) {
      throw new TypeError(
        `createAuth(): ${option} is replaced by ${replacement}.`
      )
    }
  }
  if (
    typeof settings.keys === 'object' &&
    settings.keys !== null &&
    'secretKey' in settings.keys
  ) {
    throw new TypeError(
      'createAuth(): keys.secretKey is renamed keys.privateKey.'
    )
  }
  assertKnown(settings, OPTIONS)
  assertKnown(settings.keys, KEY_OPTIONS, 'keys.')
  for (const [index, entry] of (
    settings.keys?.additionalPublicKeys ?? []
  ).entries()) {
    if (typeof entry !== 'string') {
      assertKnown(
        entry,
        ['publicKey', 'kid'],
        `keys.additionalPublicKeys[${index}].`
      )
    }
  }
  assertKnown(settings.clients, CLIENT_OPTIONS, 'clients.')
  assertKnown(
    settings.cookies,
    Object.keys(DEFAULT_COOKIE_SETTINGS),
    'cookies.'
  )
  if (!settings?.keys?.privateKey || !settings.keys.publicKey) {
    throw new TypeError(
      'createAuth(): keys.privateKey and keys.publicKey are required.'
    )
  }
  if (!settings.dataProvider) {
    throw new TypeError('createAuth(): dataProvider is required.')
  }
  if (typeof settings.issuer !== 'string' || settings.issuer === '') {
    throw new TypeError(
      'createAuth(): issuer is required (the iss claim), such as the URL of the API.'
    )
  }
  if (settings.audience !== undefined && settings.audience === '') {
    throw new TypeError('createAuth(): audience must be a non-empty string.')
  }
  const clients = settings.clients
  if (
    clients &&
    (!Array.isArray(clients.allowed) ||
      clients.allowed.length === 0 ||
      clients.allowed.some((id) => typeof id !== 'string' || id === ''))
  ) {
    throw new TypeError(
      'createAuth(): clients.allowed must be a non-empty list of client identifiers.'
    )
  }
  for (const origin of settings.cookies?.trustedOrigins ?? []) {
    let valid = false
    try {
      valid = new URL(origin).origin === origin
    } catch {
      // Invalid URL.
    }
    if (!valid) {
      throw new TypeError(
        `createAuth(): cookies.trustedOrigins: "${origin}" is not an origin (expected a scheme and a host, such as https://app.example.com, without path or trailing slash).`
      )
    }
  }
  const session = resolveSession(settings.session, 'session')
  const clientSessions: Record<string, Partial<ResolvedSessionOptions>> = {}
  for (const [clientId, override] of Object.entries(clients?.sessions ?? {})) {
    if (!clients?.allowed.includes(clientId)) {
      throw new TypeError(
        `createAuth(): clients.sessions: "${clientId}" is not in clients.allowed.`
      )
    }
    clientSessions[clientId] = resolveSession(
      override,
      `clients.sessions.${clientId}`
    )
  }
  const optional = (
    label: 'accessTokenTTL' | 'refreshTokenReuseInterval',
    fallback: number,
    min: number
  ) =>
    settings[label] === undefined
      ? fallback
      : wholeSeconds(label, settings[label], min)

  return {
    keys: settings.keys,
    dataProvider: settings.dataProvider,
    accessTokenTTL: optional('accessTokenTTL', 900, 1),
    session: {
      idleTimeout: session.idleTimeout ?? DEFAULT_IDLE_TIMEOUT,
      absoluteTimeout: session.absoluteTimeout,
    },
    clientSessions,
    issuer: settings.issuer,
    audience: settings.audience ?? settings.issuer,
    cookies: resolveCookies(settings.cookies),
    clients: settings.clients,
    onLoginFailed: settings.onLoginFailed,
    onLoginSuccess: settings.onLoginSuccess,
    rateLimits: resolveRateLimits(settings.rateLimits),
    beforeLogin: settings.beforeLogin,
    password: resolvePassword(settings.password),
    secrets: resolveSecrets(settings.secrets),
    usernameClaim: settings.usernameClaim ?? false,
    refreshTokenReuseInterval: optional('refreshTokenReuseInterval', 10, 0),
    onRefreshTokenReuse: settings.onRefreshTokenReuse,
    onEvent: settings.onEvent,
    getUserRoles: settings.getUserRoles ?? defaultUserRoles,
  }
}
