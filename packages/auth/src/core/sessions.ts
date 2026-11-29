import type {
  ResolvedAuthOptions,
  ResolvedSessionOptions,
  TokenSubject,
} from '../types.js'

export const nowInSeconds = () => Math.floor(Date.now() / 1000)

/** Claims that start a session, shared by every token of the session. */
export interface SessionClaims {
  sub: string
  username?: string
  /** Start of the session, in seconds. */
  auth_time: number
  client_id?: string
}

/** Lifetimes and client policy of the sessions. */
export interface SessionPolicy {
  /** Session lifetimes of a client. */
  lifetimes(clientId: string | undefined): ResolvedSessionOptions
  /** End of a session started at `authTime`, in seconds, if bounded. */
  end(authTime: number, clientId: string | undefined): number | undefined
  /** Whether the `clients` setting accepts a token client. */
  isClientAccepted(clientId: string | undefined): boolean
  /** Claims of a new session, for trusted code (login, scripts). */
  start(subject: TokenSubject): SessionClaims
}

export const createSessionPolicy = (
  settings: ResolvedAuthOptions
): SessionPolicy => {
  const lifetimes = (clientId: string | undefined): ResolvedSessionOptions => {
    const override =
      clientId === undefined ? undefined : settings.clientSessions[clientId]
    if (!override) return settings.session
    return {
      idleTimeout: override.idleTimeout ?? settings.session.idleTimeout,
      absoluteTimeout:
        'absoluteTimeout' in override
          ? override.absoluteTimeout
          : settings.session.absoluteTimeout,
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
    end(authTime, clientId) {
      const { absoluteTimeout } = lifetimes(clientId)
      return absoluteTimeout === undefined
        ? undefined
        : authTime + absoluteTimeout
    },
    isClientAccepted,
    start({ userId, username, clientId }) {
      if (!isClientAccepted(clientId)) {
        throw new TypeError(
          clientId === undefined
            ? 'A clientId is required by the clients setting.'
            : `Unknown client "${clientId}": add it to clients.allowed.`
        )
      }
      return {
        sub: userId,
        username,
        auth_time: nowInSeconds(),
        client_id: clientId,
      }
    },
  }
}
