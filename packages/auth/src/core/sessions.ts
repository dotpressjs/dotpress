import type {
  AmrValue,
  AuthMethod,
  ResolvedAuthOptions,
  ResolvedSessionOptions,
  TokenSubject,
} from '../types.js'
import { resolveSessionLifetimes } from '../options/session.js'

export const nowInSeconds = () => Math.floor(Date.now() / 1000)

/** Claims that start a session, shared by every token of the session. */
export interface SessionClaims {
  sub: string
  username?: string
  /** Start of the session, in seconds. */
  auth_time: number
  client_id?: string
  /** How the session started. */
  auth_method: AuthMethod
  /** Authentication methods references (RFC 8176). */
  amr: readonly AmrValue[]
  /** Impersonation: the user acting (RFC 8693). */
  act?: { sub: string }
  /** End of the session in seconds, when its lifetimes are its own. */
  sexp?: number
  /** Inactivity timeout in seconds, when its lifetimes are its own. */
  sidle?: number
}

/** What starts a session, besides its subject. */
export interface SessionStart {
  method: AuthMethod
  amr: readonly AmrValue[]
  /** Impersonation: the user acting. */
  actorId?: string
  /** Lifetimes of this session, over the settings and `session.resolve`. */
  lifetimes?: Partial<ResolvedSessionOptions>
}

/** Claims names Dotpress writes: `claims()` cannot return them. */
export const RESERVED_CLAIMS: ReadonlySet<string> = new Set([
  'sub',
  'sid',
  'jti',
  'iss',
  'aud',
  'exp',
  'iat',
  'nbf',
  'auth_time',
  'amr',
  'act',
  'client_id',
  'username',
  'auth_method',
  'sexp',
  'sidle',
])

const AUTH_METHODS: ReadonlySet<string> = new Set<AuthMethod>([
  'password',
  'magic_link',
  'passkey',
  'oauth',
  'sso',
  'impersonation',
  'token',
])

/**
 * Session claims carried by an access token, for its rotation. Tokens
 * issued before the `auth_method` claim count as password sessions.
 */
export const sessionClaimsOf = (
  claims: Record<string, unknown>,
  base: Pick<SessionClaims, 'sub' | 'auth_time' | 'client_id'>
): SessionClaims => {
  const act = claims.act as { sub?: unknown } | undefined
  return {
    ...base,
    username: typeof claims.username === 'string' ? claims.username : undefined,
    auth_method:
      typeof claims.auth_method === 'string' &&
      AUTH_METHODS.has(claims.auth_method)
        ? (claims.auth_method as AuthMethod)
        : 'password',
    amr: Array.isArray(claims.amr)
      ? claims.amr.filter(
          (value): value is AmrValue => typeof value === 'string'
        )
      : [],
    ...(typeof act?.sub === 'string' && { act: { sub: act.sub } }),
    ...(typeof claims.sexp === 'number' && { sexp: claims.sexp }),
    ...(typeof claims.sidle === 'number' && { sidle: claims.sidle }),
  }
}

/** Lifetimes and client policy of the sessions. */
export interface SessionPolicy {
  /** Session lifetimes of a client, from the settings. */
  lifetimes(clientId: string | undefined): ResolvedSessionOptions
  /** Inactivity timeout of a session, in seconds. */
  idleTimeout(claims: SessionClaims): number
  /** End of a session, in seconds, if bounded. */
  end(claims: SessionClaims): number | undefined
  /** Whether the `clients` setting accepts a token client. */
  isClientAccepted(clientId: string | undefined): boolean
  /**
   * Claims of a new session, for trusted code (login, scripts), with the
   * lifetimes of `session.resolve()`.
   */
  start(subject: TokenSubject, start: SessionStart): Promise<SessionClaims>
}

export const createSessionPolicy = (
  settings: ResolvedAuthOptions
): SessionPolicy => {
  const lifetimes = (clientId: string | undefined): ResolvedSessionOptions => {
    const { idleTimeout, absoluteTimeout } = settings.session
    const override =
      clientId === undefined ? undefined : settings.clientSessions[clientId]
    if (!override) return { idleTimeout, absoluteTimeout }
    return {
      idleTimeout: override.idleTimeout ?? idleTimeout,
      absoluteTimeout:
        'absoluteTimeout' in override
          ? override.absoluteTimeout
          : absoluteTimeout,
    }
  }

  const isClientAccepted = (clientId: string | undefined) => {
    const { clients } = settings
    if (!clients) return true
    return clientId === undefined
      ? !clients.required
      : clients.allowed.includes(clientId)
  }

  return {
    lifetimes,
    idleTimeout: (claims) =>
      claims.sidle ?? lifetimes(claims.client_id).idleTimeout,
    end(claims) {
      if (claims.sexp !== undefined) return claims.sexp
      const { absoluteTimeout } = lifetimes(claims.client_id)
      return absoluteTimeout === undefined
        ? undefined
        : claims.auth_time + absoluteTimeout
    },
    isClientAccepted,
    async start({ userId, username, clientId }, start) {
      if (!isClientAccepted(clientId)) {
        throw new TypeError(
          clientId === undefined
            ? 'A clientId is required by the clients setting.'
            : `Unknown client "${clientId}": add it to clients.allowed.`
        )
      }
      const authTime = nowInSeconds()
      const claims: SessionClaims = {
        sub: userId,
        username,
        auth_time: authTime,
        client_id: clientId,
        auth_method: start.method,
        amr: start.amr,
        ...(start.actorId !== undefined && { act: { sub: start.actorId } }),
      }

      // Lifetimes of this session: carried by its tokens, so that its
      // rotations keep them.
      const resolve = settings.session.resolve
      const resolved = resolve
        ? resolveSessionLifetimes(
            await resolve({ userId, clientId, method: start.method }),
            'session.resolve()'
          )
        : {}
      if (!resolve && !start.lifetimes) return claims
      const own = { ...lifetimes(clientId), ...resolved, ...start.lifetimes }
      return {
        ...claims,
        sidle: own.idleTimeout,
        ...(own.absoluteTimeout !== undefined && {
          sexp: authTime + own.absoluteTimeout,
        }),
      }
    },
  }
}
