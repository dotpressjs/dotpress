import type { RateLimitStore } from '@dotpress/core'
import { createOidcProtocol } from './oidc.js'
import type {
  OidcSsoConnection,
  ResolvedSsoOptions,
  SamlSsoConnection,
  SsoConnection,
  SsoDiscovery,
  SsoFeature,
  SsoProtocol,
  SsoResolvedUser,
  SsoResolveUserInput,
} from './types.js'

export type {
  OidcSsoConnection,
  ResolvedSsoOptions,
  SamlSsoConnection,
  SsoConnection,
  SsoDiscovery,
  SsoFeature,
  SsoFlow,
  SsoProfile,
  SsoProtocol,
  SsoResolvedUser,
  SsoResolveUserInput,
  SsoUrls,
} from './types.js'

export { ssoRejected } from '../core/errors.js'

interface SsoBaseOptions {
  /**
   * Routing of an address (its domain, usually): the connection and the
   * enforcement. Receives a trimmed, lowercase address.
   */
  discover?: (email: string) => Promise<SsoDiscovery | undefined>
  /**
   * The user of a login: the linked one (`existingUserId`), an account of
   * the address, or a new one (`created: true`). Throws `ssoRejected()` to
   * refuse it.
   */
  resolveUser: (input: SsoResolveUserInput) => Promise<SsoResolvedUser>
  /**
   * Public URL of the auth routes (`https://api.example.com/auth`): the
   * routes of a connection are under `<baseUrl>/sso/<connectionId>`.
   * `http` only for `localhost` and `127.0.0.1`.
   */
  baseUrl: string
  /** IdP MFA counts as MFA (`amr` gets `mfa`). Defaults to `false`. */
  trustIdpMfa?: boolean
  /**
   * SAML assertion IDs, each kept until its end so that it is accepted
   * once. Required with `createSamlProtocol()` (the store of `rateLimits`
   * is not used by default: a memory store evicts its oldest keys, so its
   * counters could push the IDs out). With several instances, a shared
   * store; `createMemoryRateLimitStore()` for a single instance.
   */
  replayStore?: RateLimitStore
  /**
   * Protocols besides OpenID Connect (built in), one per protocol:
   * `createSamlProtocol()` of `@dotpress/auth/saml`.
   */
  protocols?: readonly SsoProtocol[]
  /** Fetch of the requests to the OpenID Connect IdPs: proxies, tests. */
  fetch?: typeof fetch
}

/** Connections listed in the options. */
interface SsoStaticConnections {
  /** The connections, with distinct ids. */
  connections: readonly SsoConnection[]
  findConnection?: never
}

/** Connections loaded per login: a table of tenants. */
interface SsoDynamicConnections {
  connections?: never
  /**
   * The connection of an id, or `undefined`. An id has letters, digits,
   * `_` and `-` (128 at most); the connection has only the fields of
   * `SsoConnection`.
   */
  findConnection: (connectionId: string) => Promise<SsoConnection | undefined>
}

/** Options of {@link createSso}: `connections` or `findConnection`. */
export type SsoOptions = SsoBaseOptions &
  (SsoStaticConnections | SsoDynamicConnections)

const FN = 'createSso()'

const OPTIONS = [
  'connections',
  'findConnection',
  'discover',
  'resolveUser',
  'baseUrl',
  'trustIdpMfa',
  'replayStore',
  'protocols',
  'fetch',
] satisfies (keyof SsoBaseOptions | 'connections' | 'findConnection')[]

const OIDC_FIELDS = [
  'id',
  'protocol',
  'issuer',
  'clientId',
  'clientSecret',
  'scopes',
  'trustEmail',
  'enabled',
] satisfies (keyof OidcSsoConnection)[]

const SAML_FIELDS = [
  'id',
  'protocol',
  'idpEntityId',
  'idpSsoUrl',
  'idpCertificates',
  'signRequests',
  'wantAssertionsSigned',
  'allowIdpInitiated',
  'trustEmail',
  'enabled',
] satisfies (keyof SamlSsoConnection)[]

const CONNECTION_ID = /^[A-Za-z0-9_-]{1,128}$/
// A scope token of RFC 6749: printable ASCII but space, `"` and `\`.
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/
const LOOPBACK = ['localhost', '127.0.0.1']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const urlOf = (value: unknown): URL | undefined => {
  try {
    return typeof value === 'string' ? new URL(value) : undefined
  } catch {
    return undefined
  }
}

const baseUrlOf = (value: unknown): string => {
  const url = urlOf(value)
  if (
    !url ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && LOOPBACK.includes(url.hostname))
    ) ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/.test(value as string)
  ) {
    throw new TypeError(
      `${FN}: baseUrl must be an https URL without query or hash, like "https://api.example.com/auth" (http for localhost only).`
    )
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * A copy of a connection, checked: `where` names it in the errors. The
 * errors name the fields, never their values.
 */
const connectionOf = (value: unknown, where: string): SsoConnection => {
  if (!isRecord(value)) {
    throw new TypeError(`${FN}: ${where} must be an object.`)
  }
  if (typeof value.id !== 'string' || !CONNECTION_ID.test(value.id)) {
    throw new TypeError(
      `${FN}: ${where}: id must be 1 to 128 letters, digits, "_" or "-", like "acme-okta".`
    )
  }
  const label = `${FN}: connection "${value.id}"`
  const { protocol } = value
  if (protocol !== 'oidc' && protocol !== 'saml') {
    throw new TypeError(`${label}: protocol must be "oidc" or "saml".`)
  }
  const known: readonly string[] =
    protocol === 'oidc' ? OIDC_FIELDS : SAML_FIELDS
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) {
      throw new TypeError(`${label}: unknown field "${key}".`)
    }
  }
  const text = (name: string): string => {
    const field = value[name]
    if (typeof field !== 'string' || field.trim() === '') {
      throw new TypeError(`${label}: ${name} must be a non-empty string.`)
    }
    return field
  }
  const https = (name: string): string => {
    const url = urlOf(value[name])
    if (url?.protocol !== 'https:' || url.hash !== '') {
      throw new TypeError(
        `${label}: ${name} must be an https URL, like "https://login.example.com".`
      )
    }
    return value[name] as string
  }
  const flag = (name: string): boolean | undefined => {
    const field = value[name]
    if (field !== undefined && typeof field !== 'boolean') {
      throw new TypeError(`${label}: ${name} must be a boolean.`)
    }
    return field
  }
  const enabled = flag('enabled')
  if (enabled === undefined) {
    throw new TypeError(`${label}: enabled must be a boolean.`)
  }
  if (protocol === 'oidc') {
    const scopes = value.scopes
    if (
      scopes !== undefined &&
      (!Array.isArray(scopes) ||
        !scopes.every(
          (scope) => typeof scope === 'string' && SCOPE_TOKEN.test(scope)
        ) ||
        !scopes.includes('openid'))
    ) {
      throw new TypeError(
        `${label}: scopes must be a list of scopes with "openid", like ["openid", "email"].`
      )
    }
    const trustEmail = flag('trustEmail')
    return Object.freeze({
      id: value.id,
      protocol,
      issuer: https('issuer'),
      clientId: text('clientId'),
      clientSecret: text('clientSecret'),
      ...(scopes !== undefined && {
        scopes: Object.freeze([...(scopes as string[])]),
      }),
      ...(trustEmail !== undefined && { trustEmail }),
      enabled,
    })
  }
  const certificates = value.idpCertificates
  if (
    !Array.isArray(certificates) ||
    certificates.length === 0 ||
    !certificates.every(
      (certificate) =>
        typeof certificate === 'string' && certificate.trim() !== ''
    )
  ) {
    throw new TypeError(
      `${label}: idpCertificates must be a non-empty list of certificates (PEM or base64).`
    )
  }
  const signRequests = flag('signRequests')
  const wantAssertionsSigned = flag('wantAssertionsSigned')
  const allowIdpInitiated = flag('allowIdpInitiated')
  const trustEmail = flag('trustEmail')
  return Object.freeze({
    id: value.id,
    protocol,
    idpEntityId: text('idpEntityId'),
    idpSsoUrl: https('idpSsoUrl'),
    idpCertificates: Object.freeze([...(certificates as string[])]),
    ...(signRequests !== undefined && { signRequests }),
    ...(wantAssertionsSigned !== undefined && { wantAssertionsSigned }),
    ...(allowIdpInitiated !== undefined && { allowIdpInitiated }),
    ...(trustEmail !== undefined && { trustEmail }),
    enabled,
  })
}

const functionOf = <T>(name: string, value: unknown): T => {
  if (typeof value !== 'function') {
    throw new TypeError(`${FN}: ${name} must be a function.`)
  }
  return value as T
}

const protocolsOf = (value: unknown): Map<string, SsoProtocol> => {
  const protocols = new Map<string, SsoProtocol>()
  if (value === undefined) return protocols
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${FN}: protocols must be a list, like [createSamlProtocol()].`
    )
  }
  for (const protocol of value as unknown[]) {
    if (
      !isRecord(protocol) ||
      typeof protocol.start !== 'function' ||
      typeof protocol.finish !== 'function' ||
      (protocol.metadata !== undefined &&
        typeof protocol.metadata !== 'function')
    ) {
      throw new TypeError(
        `${FN}: protocols must be SSO protocols, like createSamlProtocol() of @dotpress/auth/saml.`
      )
    }
    if (protocol.protocol === 'oidc') {
      throw new TypeError(
        `${FN}: protocols: OpenID Connect is built in; give the other protocols only.`
      )
    }
    if (protocol.protocol !== 'saml') {
      throw new TypeError(`${FN}: protocols: unknown protocol.`)
    }
    if (protocols.has(protocol.protocol)) {
      throw new TypeError(
        `${FN}: protocols: "${protocol.protocol}" is given twice.`
      )
    }
    protocols.set(protocol.protocol, protocol as unknown as SsoProtocol)
  }
  return protocols
}

const resolveOptions = (input: SsoOptions): ResolvedSsoOptions => {
  const replayStore: unknown = input.replayStore
  if (
    replayStore !== undefined &&
    !(
      isRecord(replayStore) &&
      typeof replayStore.increment === 'function' &&
      typeof replayStore.reset === 'function'
    )
  ) {
    throw new TypeError(
      `${FN}: replayStore must be a RateLimitStore, like createMemoryRateLimitStore().`
    )
  }
  const trustIdpMfa = input.trustIdpMfa ?? false
  if (typeof trustIdpMfa !== 'boolean') {
    throw new TypeError(`${FN}: trustIdpMfa must be a boolean.`)
  }
  return Object.freeze({
    trustIdpMfa,
    replayStore: input.replayStore,
    baseUrl: baseUrlOf(input.baseUrl),
  })
}

/**
 * Enterprise single sign-on of `createAuth()`: each tenant logs in with
 * its IdP, over OpenID Connect (built in, with `oauth4webapi`, an optional
 * peer dependency of `@dotpress/auth`) or SAML 2.0 (`createSamlProtocol()`
 * of `@dotpress/auth/saml`). The connections are listed, or loaded per
 * login with `findConnection`; only enabled ones log in.
 *
 * @example
 * import { createSso, ssoRejected } from '@dotpress/auth/sso'
 *
 * const auth = createAuth({
 *   // …
 *   sso: createSso({
 *     baseUrl: 'https://api.example.com/auth',
 *     findConnection: (id) => db.ssoConnections.find(id),
 *     discover: async (email) => {
 *       const domain = await db.ssoDomains.find(email.split('@')[1])
 *       return domain && { connectionId: domain.connectionId, enforced: true }
 *     },
 *     resolveUser: async ({ connection, profile, existingUserId }) => {
 *       if (existingUserId) return { userId: existingUserId }
 *       // Trust an address only when the IdP verified it, in the domain
 *       // the tenant of the connection proved it owns.
 *       if (!profile.email || !profile.emailVerified) {
 *         throw ssoRejected('EMAIL_NOT_VERIFIED')
 *       }
 *       const tenant = await db.tenants.findByConnection(connection.id)
 *       if (profile.email.split('@')[1] !== tenant.verifiedDomain) {
 *         throw ssoRejected('FOREIGN_DOMAIN')
 *       }
 *       const user = await db.users.upsertMember(connection.id, profile.email)
 *       return { userId: user.id, created: user.created }
 *     },
 *   }),
 * })
 */
export const createSso = (options: SsoOptions): SsoFeature => {
  if (!isRecord(options)) {
    throw new TypeError(`${FN}: options must be an object.`)
  }
  for (const key of Object.keys(options)) {
    if (!(OPTIONS as readonly string[]).includes(key)) {
      throw new TypeError(`${FN}: unknown option "${key}".`)
    }
  }
  if (
    (options.connections === undefined) ===
    (options.findConnection === undefined)
  ) {
    throw new TypeError(
      `${FN}: give connections (a list) or findConnection (a function), not both.`
    )
  }
  const resolved = resolveOptions(options)
  const resolveUser = functionOf<SsoOptions['resolveUser']>(
    'resolveUser',
    options.resolveUser
  )
  const discover =
    options.discover === undefined
      ? undefined
      : functionOf<NonNullable<SsoOptions['discover']>>(
          'discover',
          options.discover
        )
  if (options.fetch !== undefined && typeof options.fetch !== 'function') {
    throw new TypeError(`${FN}: fetch must be a function.`)
  }
  const protocols = protocolsOf(options.protocols)
  if (protocols.has('saml') && !resolved.replayStore) {
    throw new TypeError(
      `${FN}: replayStore is required with createSamlProtocol(): a store that keeps the SAML assertion IDs, shared by the instances (createMemoryRateLimitStore() for a single instance).`
    )
  }
  protocols.set('oidc', createOidcProtocol({ fetch: options.fetch }))

  let load: (connectionId: string) => Promise<SsoConnection | undefined>
  if (options.connections !== undefined) {
    if (
      !Array.isArray(options.connections) ||
      options.connections.length === 0
    ) {
      throw new TypeError(`${FN}: connections must be a non-empty list.`)
    }
    const connections = new Map<string, SsoConnection>()
    options.connections.forEach((value: unknown, index) => {
      const connection = connectionOf(value, `connections[${index}]`)
      if (connections.has(connection.id)) {
        throw new TypeError(
          `${FN}: connection "${connection.id}" is given twice.`
        )
      }
      connections.set(connection.id, connection)
    })
    load = async (connectionId) => connections.get(connectionId)
  } else {
    const find = functionOf<SsoDynamicConnections['findConnection']>(
      'findConnection',
      options.findConnection
    )
    load = async (connectionId) => {
      const value: unknown = await find(connectionId)
      if (value === undefined) return undefined
      const connection = connectionOf(
        value,
        `findConnection("${connectionId}")`
      )
      if (connection.id !== connectionId) {
        throw new TypeError(
          `${FN}: findConnection("${connectionId}") returned connection "${connection.id}".`
        )
      }
      return connection
    }
  }

  const protocolOf = (connection: SsoConnection): SsoProtocol => {
    const protocol = protocols.get(connection.protocol)
    if (!protocol) {
      throw new TypeError(
        `${FN}: connection "${connection.id}" uses ${connection.protocol}: add createSamlProtocol() of @dotpress/auth/saml to protocols.`
      )
    }
    return protocol
  }

  return Object.freeze({
    options: resolved,

    async findConnection(connectionId: string) {
      if (
        typeof connectionId !== 'string' ||
        !CONNECTION_ID.test(connectionId)
      ) {
        return undefined
      }
      const connection = await load(connectionId)
      if (!connection?.enabled) return undefined
      protocolOf(connection)
      return connection
    },

    discover:
      discover &&
      (async (email: string) => {
        const result: unknown = await discover(email.trim().toLowerCase())
        if (result === undefined) return undefined
        if (
          !isRecord(result) ||
          typeof result.connectionId !== 'string' ||
          !CONNECTION_ID.test(result.connectionId)
        ) {
          throw new TypeError(
            `${FN}: discover must return undefined or { connectionId, enforced }, with the id of a connection.`
          )
        }
        if (typeof result.enforced !== 'boolean') {
          throw new TypeError(
            `${FN}: discover returned a routing without enforced (a boolean).`
          )
        }
        return { connectionId: result.connectionId, enforced: result.enforced }
      }),

    async resolveUser(input: SsoResolveUserInput) {
      const result: unknown = await resolveUser(input)
      if (
        !isRecord(result) ||
        typeof result.userId !== 'string' ||
        result.userId === ''
      ) {
        throw new TypeError(
          `${FN}: resolveUser must return { userId }, with a non-empty string.`
        )
      }
      if (result.created !== undefined && typeof result.created !== 'boolean') {
        throw new TypeError(
          `${FN}: resolveUser returned a created that is not a boolean.`
        )
      }
      return {
        userId: result.userId,
        ...(result.created !== undefined && { created: result.created }),
      }
    },

    protocolOf,
  })
}
