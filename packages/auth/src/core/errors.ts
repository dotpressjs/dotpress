import { HttpError } from '@dotpress/core'
import type { PasswordRule } from '../password/policy.js'
import type { AuthMethod } from '../types.js'

export type AuthErrorCode =
  | 'INVALID_ACCESS_TOKEN'
  | 'INVALID_REFRESH_TOKEN'
  | 'EXPIRED_REFRESH_TOKEN'
  /** A used refresh token was presented again: its session is revoked. */
  | 'REFRESH_TOKEN_REUSED'
  /** Valid access token of a revoked session (`isSessionRevoked()`). */
  | 'SESSION_REVOKED'
  /** A password against the policy, with `data.rule`. */
  | 'WEAK_PASSWORD'
  | 'SIGN_UP_DISABLED'
  /** Rejected by `users.create()` (`signUpRejected()`), with `data.reason`. */
  | 'SIGN_UP_REJECTED'
  /** Unknown, expired or consumed link token. */
  | 'INVALID_TOKEN'
  /** Wrong current password. */
  | 'INVALID_PASSWORD'
  /** An account without password. */
  | 'PASSWORD_NOT_SET'
  /** An address used by another account. */
  | 'EMAIL_TAKEN'
  /** `messages.send()` failed. */
  | 'PROVIDER_UNAVAILABLE'
  /** Unknown, suspended or disabled account. */
  | 'ACCOUNT_NOT_FOUND'
  /** A PKCE `codeVerifier` missing, or not matching the `codeChallenge`. */
  | 'INVALID_CODE_VERIFIER'
  /** A handoff code without `codeChallenge`, with `handoff.pkce: 'required'`. */
  | 'CODE_CHALLENGE_REQUIRED'
  /** The account gate rejected a login. */
  | 'ACCOUNT_SUSPENDED'
  | 'ACCOUNT_DISABLED'
  /** Password login of an unverified account (`emailVerification.required`). */
  | 'EMAIL_NOT_VERIFIED'
  /** `clients.isUserRoleAllowed` refused the client of a login. */
  | 'CLIENT_NOT_ALLOWED'
  /** `beforeSession` rejected a login, with `data.reason`. */
  | 'SESSION_REJECTED'
  /** `MFA_REQUIRED` with `data.maxAgeSeconds`: a second factor is needed. */
  | 'MFA_REQUIRED'
  /** `scope: 'all'` logout of an impersonation session. */
  | 'IMPERSONATION_FORBIDDEN'
  /** `data.maxAgeSeconds` and `data.methods`: authenticate again. */
  | 'REAUTHENTICATION_REQUIRED'
  | MfaErrorCode
  | PasskeyErrorCode
  | OAuthErrorCode
  | SsoErrorCode

const MFA_CODES = [
  /** Unknown, expired or exhausted challenge (401). */
  'INVALID_MFA_CHALLENGE',
  /** Wrong code of a second factor (400). */
  'INVALID_CODE',
  /** `mfa.required` applies to a user who cannot pass a second factor (403). */
  'MFA_ENROLLMENT_REQUIRED',
  'MFA_FACTOR_NOT_FOUND',
  /** `mfa.maxFactors` reached (409). */
  'MFA_FACTOR_LIMIT_REACHED',
  /** A verified factor of the same type, or the same phone number (409). */
  'MFA_FACTOR_ALREADY_ENROLLED',
  /** A primary factor must be verified (409). */
  'MFA_FACTOR_NOT_VERIFIED',
  /** Recovery codes without verified factor (409). */
  'MFA_NOT_ENABLED',
  /** A phone number refused by `mfa.sms.allow` (403). */
  'PHONE_NUMBER_NOT_ALLOWED',
] as const

/** Errors of the second factors. */
export type MfaErrorCode = (typeof MFA_CODES)[number]

const PASSKEY_CODES = [
  /** Invalid registration or authentication response, or challenge (401). */
  'PASSKEY_VERIFICATION_FAILED',
  /** Signature counter regression: a cloned authenticator (401). */
  'PASSKEY_COUNTER_INVALID',
  /** Credential ID already stored (409). */
  'PASSKEY_ALREADY_REGISTERED',
  /** `maxPerUser` reached (409). */
  'PASSKEY_LIMIT_REACHED',
  'PASSKEY_NOT_FOUND',
  /** Removing the last way to log in of an account (409). */
  'LAST_LOGIN_METHOD',
] as const

/** Errors of the passkeys. */
export type PasskeyErrorCode = (typeof PASSKEY_CODES)[number]

const OAUTH_CODES = [
  /** Missing, expired or mismatched state of a flow (400). */
  'OAUTH_STATE_INVALID',
  /** Refused or invalid answer of the provider (401). */
  'OAUTH_FAILED',
  /** Unverified provider address for a sign-up or a link by email (403). */
  'OAUTH_EMAIL_NOT_VERIFIED',
  /** An account uses the address: log in and link (`linking: 'explicit'`, 409). */
  'ACCOUNT_LINK_REQUIRED',
  /** The provider account is linked to another user (409). */
  'IDENTITY_ALREADY_LINKED',
  'IDENTITY_NOT_FOUND',
] as const

/** Errors of the OAuth logins. */
export type OAuthErrorCode = (typeof OAUTH_CODES)[number]

const SSO_CODES = [
  /** Unknown or disabled connection (404). */
  'SSO_NOT_CONFIGURED',
  /** Invalid SAML response or OIDC answer of the IdP (401). */
  'SSO_ASSERTION_INVALID',
  /** Rejected by `resolveUser` (`ssoRejected()`), with `data.reason` (403). */
  'SSO_REJECTED',
  /** The address logs in with SSO, with `data.connectionId` (403). */
  'SSO_REQUIRED',
] as const

/** Errors of the single sign-on. */
export type SsoErrorCode = (typeof SSO_CODES)[number]

/**
 * Error raised by the services of the auth service. `data` carries the
 * details of `WEAK_PASSWORD` (`rule`) and `SIGN_UP_REJECTED` (`reason`).
 */
export class AuthError extends Error {
  readonly data: Readonly<Record<string, unknown>> | undefined

  constructor(
    readonly code: AuthErrorCode,
    options?: ErrorOptions & { data?: Record<string, unknown> }
  ) {
    super(code, options)
    this.name = 'AuthError'
    this.data = options?.data
  }
}

/**
 * Thrown by `users.create()` to reject a sign-up: the route answers `400
 * SIGN_UP_REJECTED` with `data.reason`, and the transaction of the step
 * is rolled back.
 *
 * @example
 * if (!invitation) throw signUpRejected('INVITATION_INVALID')
 */
export const signUpRejected = (reason: string): AuthError => {
  if (typeof reason !== 'string' || reason === '') {
    throw new TypeError('signUpRejected(): reason must be a non-empty string.')
  }
  return new AuthError('SIGN_UP_REJECTED', { data: { reason } })
}

/**
 * Rejects an SSO login from `resolveUser` of `createSso()`: the login
 * answers `403 SSO_REJECTED` with `data.reason`.
 *
 * @example
 * if (!member.active) throw ssoRejected('MEMBER_INACTIVE')
 */
export const ssoRejected = (reason: string): AuthError => {
  if (typeof reason !== 'string' || reason === '') {
    throw new TypeError('ssoRejected(): reason must be a non-empty string.')
  }
  return new AuthError('SSO_REJECTED', { data: { reason } })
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
  /** The session of the access token is revoked. */
  | 'SESSION_REVOKED'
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
  /** Over a rate limit other than login, with `Retry-After`. */
  | 'TOO_MANY_REQUESTS'
  /** Valid password, unverified email (`emailVerification.required`). */
  | 'EMAIL_NOT_VERIFIED'
  /** A password against the policy, with `data.rule`. */
  | 'WEAK_PASSWORD'
  /** `signUp.mode: 'closed'`. */
  | 'SIGN_UP_DISABLED'
  /** Rejected by `users.create()`, with `data.reason`. */
  | 'SIGN_UP_REJECTED'
  /** Rejected by `beforeSession`, with `data.reason`. */
  | 'SESSION_REJECTED'
  | MfaErrorCode
  | PasskeyErrorCode
  | OAuthErrorCode
  | SsoErrorCode
  /** Unknown, expired or consumed link token. */
  | 'INVALID_TOKEN'
  /** Wrong current password. */
  | 'INVALID_PASSWORD'
  /** Password change of an account without password. */
  | 'PASSWORD_NOT_SET'
  /** The new address is used by another account. */
  | 'EMAIL_TAKEN'
  /** The message could not be delivered. */
  | 'PROVIDER_UNAVAILABLE'
  /** A PKCE `codeVerifier` missing, or not matching the `codeChallenge`. */
  | 'INVALID_CODE_VERIFIER'
  /** A handoff code without `codeChallenge`, with `handoff.pkce: 'required'`. */
  | 'CODE_CHALLENGE_REQUIRED'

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
  TOO_MANY_REQUESTS: { retryAfterSeconds: number }
  WEAK_PASSWORD: { rule: PasswordRule }
  SIGN_UP_REJECTED: { reason: string }
  SESSION_REJECTED: { reason: string }
  SSO_REJECTED: { reason: string }
  SSO_REQUIRED: { connectionId: string }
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
  SESSION_REVOKED: {
    status: 401,
    message: 'The session has been revoked. Log in again.',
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
  TOO_MANY_REQUESTS: {
    status: 429,
    message: 'Too many requests. Try again later.',
  },
  EMAIL_NOT_VERIFIED: {
    status: 403,
    message: 'Verify your email address to log in.',
  },
  WEAK_PASSWORD: {
    status: 400,
    message: 'This password does not meet the password policy.',
  },
  SIGN_UP_DISABLED: { status: 403, message: 'Sign-up is disabled.' },
  SIGN_UP_REJECTED: { status: 400, message: 'The sign-up was rejected.' },
  SESSION_REJECTED: { status: 403, message: 'The login was rejected.' },
  INVALID_MFA_CHALLENGE: {
    status: 401,
    message: 'This verification has expired. Log in again.',
  },
  INVALID_CODE: { status: 400, message: 'Invalid code.' },
  MFA_ENROLLMENT_REQUIRED: {
    status: 403,
    message: 'Set up a second factor to log in.',
  },
  MFA_FACTOR_NOT_FOUND: { status: 404, message: 'Factor not found.' },
  MFA_FACTOR_LIMIT_REACHED: {
    status: 409,
    message: 'This account has the maximum number of factors.',
  },
  MFA_FACTOR_ALREADY_ENROLLED: {
    status: 409,
    message: 'This factor is already set up.',
  },
  MFA_FACTOR_NOT_VERIFIED: {
    status: 409,
    message: 'This factor is not confirmed.',
  },
  MFA_NOT_ENABLED: {
    status: 409,
    message: 'Set up a second factor first.',
  },
  PHONE_NUMBER_NOT_ALLOWED: {
    status: 403,
    message: 'This phone number cannot receive codes.',
  },
  PASSKEY_VERIFICATION_FAILED: {
    status: 401,
    message: 'This passkey could not be verified.',
  },
  PASSKEY_COUNTER_INVALID: {
    status: 401,
    message: 'This passkey may have been cloned. Use another way to log in.',
  },
  PASSKEY_ALREADY_REGISTERED: {
    status: 409,
    message: 'This passkey is already registered.',
  },
  PASSKEY_LIMIT_REACHED: {
    status: 409,
    message: 'This account has the maximum number of passkeys.',
  },
  PASSKEY_NOT_FOUND: { status: 404, message: 'Passkey not found.' },
  LAST_LOGIN_METHOD: {
    status: 409,
    message: 'This is the last way to log in to this account.',
  },
  OAUTH_STATE_INVALID: {
    status: 400,
    message: 'This login has expired or was started elsewhere. Try again.',
  },
  OAUTH_FAILED: {
    status: 401,
    message: 'The login with this provider failed.',
  },
  OAUTH_EMAIL_NOT_VERIFIED: {
    status: 403,
    message: 'The provider has not verified this email address.',
  },
  ACCOUNT_LINK_REQUIRED: {
    status: 409,
    message:
      'An account uses this email address. Log in, then link this provider.',
  },
  IDENTITY_ALREADY_LINKED: {
    status: 409,
    message: 'This provider account is linked to another user.',
  },
  IDENTITY_NOT_FOUND: { status: 404, message: 'Identity not found.' },
  INVALID_TOKEN: {
    status: 400,
    message: 'This link is invalid or has expired.',
  },
  INVALID_PASSWORD: { status: 401, message: 'Invalid password.' },
  PASSWORD_NOT_SET: {
    status: 409,
    message: 'This account has no password.',
  },
  EMAIL_TAKEN: {
    status: 409,
    message: 'This email address is already used.',
  },
  PROVIDER_UNAVAILABLE: {
    status: 503,
    message: 'A required service is unavailable. Try again later.',
  },
  SSO_NOT_CONFIGURED: {
    status: 404,
    message: 'This single sign-on connection is not available.',
  },
  SSO_ASSERTION_INVALID: {
    status: 401,
    message: 'The answer of the identity provider is invalid.',
  },
  SSO_REJECTED: { status: 403, message: 'The login was rejected.' },
  SSO_REQUIRED: {
    status: 403,
    message: 'This address logs in with single sign-on.',
  },
  SESSION_NOT_FOUND: { status: 404, message: 'Session not found.' },
  INVALID_CODE_VERIFIER: {
    status: 400,
    message: 'The code verifier does not match the code challenge.',
  },
  CODE_CHALLENGE_REQUIRED: {
    status: 400,
    message: 'A PKCE code challenge is required.',
  },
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

/** Codes of the services that are also route codes. */
const ROUTE_CODES = new Set<string>([
  'WEAK_PASSWORD',
  'SIGN_UP_DISABLED',
  'SIGN_UP_REJECTED',
  'INVALID_TOKEN',
  'INVALID_PASSWORD',
  'PASSWORD_NOT_SET',
  'EMAIL_TAKEN',
  'PROVIDER_UNAVAILABLE',
  'INVALID_CODE_VERIFIER',
  'CODE_CHALLENGE_REQUIRED',
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_DISABLED',
  'EMAIL_NOT_VERIFIED',
  'SESSION_REJECTED',
  'MFA_REQUIRED',
  'IMPERSONATION_FORBIDDEN',
  'SESSION_REVOKED',
  'REAUTHENTICATION_REQUIRED',
  ...MFA_CODES,
  ...PASSKEY_CODES,
  ...OAUTH_CODES,
  ...SSO_CODES,
])

/**
 * The route error of an `AuthError` of the services; other errors are
 * thrown again (internal errors).
 */
export const routeErrorOf = (error: unknown): HttpError => {
  if (!(error instanceof AuthError)) throw error
  // A refused client answers like a wrong password at login.
  if (error.code === 'CLIENT_NOT_ALLOWED')
    return authRouteError('INVALID_LOGIN')
  if (!ROUTE_CODES.has(error.code)) throw error
  const { status, message } = CATALOG[error.code as AuthRouteErrorCode]
  return new HttpError(
    status,
    error.code,
    message,
    error.data && { data: error.data }
  )
}
