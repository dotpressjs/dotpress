import { HttpError } from '@dotpress/core'
import type { AuthMethod } from '../types.js'

export type AuthErrorCode =
  | 'INVALID_ACCESS_TOKEN'
  | 'INVALID_REFRESH_TOKEN'
  | 'EXPIRED_REFRESH_TOKEN'
  /** A used refresh token was presented again: its session is revoked. */
  | 'REFRESH_TOKEN_REUSED'
  /** Valid access token of a revoked session (`isSessionRevoked()`). */
  | 'SESSION_REVOKED'

/**
 * Error raised by the token helpers.
 */
export class AuthError extends Error {
  constructor(
    readonly code: AuthErrorCode,
    options?: ErrorOptions
  ) {
    super(code, options)
    this.name = 'AuthError'
  }
}

/**
 * Code of an error of the authentication routes, in the `error` field of
 * the response: test it, or the status, never the message. New codes may
 * be added in minor versions.
 */
export type AuthRouteErrorCode =
  /** Unknown username, wrong password, or account without password. */
  | 'INVALID_LOGIN'
  /** Over a login rate limit, with `Retry-After`. */
  | 'TOO_MANY_LOGIN_ATTEMPTS'
  /** `/auth/refresh` without tokens, in the body or as cookies. */
  | 'NO_TOKENS_PROVIDED'
  /** Unknown, revoked or reused refresh token. */
  | 'INVALID_REFRESH_TOKEN'
  /** The session reached its inactivity or absolute timeout. */
  | 'EXPIRED_REFRESH_TOKEN'
  /** `/auth/restore` without the cookie mode. */
  | 'COOKIES_NOT_ENABLED'
  /** `/auth/restore` without `cookies.accessTokenInCookie`. */
  | 'ACCESS_TOKEN_NOT_IN_COOKIE'
  /** `/auth/restore` without the refresh token cookie. */
  | 'NO_REFRESH_TOKEN'
  /** `/auth/restore` without the access token cookie. */
  | 'NO_ACCESS_TOKEN'
  /** A cookie request from an untrusted origin. */
  | 'CROSS_ORIGIN_REQUEST'
  /** Valid password, suspended account (account gate). */
  | 'ACCOUNT_SUSPENDED'
  /** Valid password, disabled account (account gate). */
  | 'ACCOUNT_DISABLED'
  /** A route forbidden to impersonation sessions (`forbidImpersonation`). */
  | 'IMPERSONATION_FORBIDDEN'
  /** The session must authenticate again (`requireRecentAuth()`). */
  | 'REAUTHENTICATION_REQUIRED'
  /** The session must satisfy multi-factor authentication (`requireMfa()`). */
  | 'MFA_REQUIRED'
  /** `DELETE /auth/sessions/:sessionId` of an unknown or foreign session. */
  | 'SESSION_NOT_FOUND'

/** Details of the codes that carry some, in the `data` field. */
export interface AuthRouteErrorData {
  TOO_MANY_LOGIN_ATTEMPTS: { retryAfterSeconds: number }
  REAUTHENTICATION_REQUIRED: {
    maxAgeSeconds: number
    /** Methods that reauthenticate the session. */
    methods: readonly AuthMethod[]
  }
  /** `maxAgeSeconds` when an age applies. */
  MFA_REQUIRED: { maxAgeSeconds?: number }
}

/** Status and message of each route error code. */
const CATALOG: Readonly<
  Record<AuthRouteErrorCode, { status: number; message: string }>
> = {
  INVALID_LOGIN: { status: 401, message: 'Invalid username or password.' },
  TOO_MANY_LOGIN_ATTEMPTS: {
    status: 429,
    message: 'Too many failed login attempts. Try again later.',
  },
  NO_TOKENS_PROVIDED: {
    status: 401,
    message: 'No tokens provided: send the refresh token and the access token.',
  },
  INVALID_REFRESH_TOKEN: {
    status: 401,
    message: 'Invalid refresh token. Log in again.',
  },
  EXPIRED_REFRESH_TOKEN: {
    status: 401,
    message: 'The session has expired. Log in again.',
  },
  COOKIES_NOT_ENABLED: {
    status: 401,
    message: 'The cookie mode is not enabled.',
  },
  ACCESS_TOKEN_NOT_IN_COOKIE: {
    status: 401,
    message: 'The access token is not stored in a cookie.',
  },
  NO_REFRESH_TOKEN: { status: 401, message: 'No refresh token cookie.' },
  NO_ACCESS_TOKEN: { status: 401, message: 'No access token cookie.' },
  CROSS_ORIGIN_REQUEST: {
    status: 403,
    message: 'Cross-origin request from an untrusted origin.',
  },
  ACCOUNT_SUSPENDED: { status: 403, message: 'This account is suspended.' },
  ACCOUNT_DISABLED: { status: 403, message: 'This account is disabled.' },
  IMPERSONATION_FORBIDDEN: {
    status: 403,
    message: 'Not allowed while impersonating a user.',
  },
  REAUTHENTICATION_REQUIRED: {
    status: 403,
    message: 'Authenticate again to continue.',
  },
  MFA_REQUIRED: {
    status: 403,
    message: 'Multi-factor authentication is required.',
  },
  SESSION_NOT_FOUND: { status: 404, message: 'Session not found.' },
}

/**
 * The error of an authentication route, with its status, its message,
 * and its details for the codes that carry some.
 */
export const authRouteError = <Code extends AuthRouteErrorCode>(
  code: Code,
  ...[data]: Code extends keyof AuthRouteErrorData
    ? [data: AuthRouteErrorData[Code]]
    : []
): HttpError => {
  const { status, message } = CATALOG[code]
  return new HttpError(status, code, message, data && { data })
}
