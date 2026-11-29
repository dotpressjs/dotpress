import { HttpError } from '@dotpress/core'
import { describe, expect, it } from 'vitest'
import type { AuthRouteErrorCode } from '../src/index.js'
import { authRouteError } from '../src/core/errors.js'

const STATUSES: Record<AuthRouteErrorCode, number> = {
  INVALID_LOGIN: 401,
  TOO_MANY_LOGIN_ATTEMPTS: 429,
  NO_TOKENS_PROVIDED: 401,
  INVALID_REFRESH_TOKEN: 401,
  EXPIRED_REFRESH_TOKEN: 401,
  COOKIES_NOT_ENABLED: 401,
  ACCESS_TOKEN_NOT_IN_COOKIE: 401,
  NO_REFRESH_TOKEN: 401,
  NO_ACCESS_TOKEN: 401,
  CROSS_ORIGIN_REQUEST: 403,
  ACCOUNT_SUSPENDED: 403,
  ACCOUNT_DISABLED: 403,
  IMPERSONATION_FORBIDDEN: 403,
  REAUTHENTICATION_REQUIRED: 403,
  MFA_REQUIRED: 403,
  SESSION_NOT_FOUND: 404,
  TOO_MANY_REQUESTS: 429,
  EMAIL_NOT_VERIFIED: 403,
  WEAK_PASSWORD: 400,
  SIGN_UP_DISABLED: 403,
  SIGN_UP_REJECTED: 400,
  SESSION_REJECTED: 403,
  INVALID_TOKEN: 400,
  INVALID_PASSWORD: 401,
  PASSWORD_NOT_SET: 409,
  EMAIL_TAKEN: 409,
  PROVIDER_UNAVAILABLE: 503,
  INVALID_CODE_VERIFIER: 400,
  CODE_CHALLENGE_REQUIRED: 400,
  INVALID_MFA_CHALLENGE: 401,
  INVALID_CODE: 400,
  MFA_ENROLLMENT_REQUIRED: 403,
  MFA_FACTOR_NOT_FOUND: 404,
  MFA_FACTOR_LIMIT_REACHED: 409,
  MFA_FACTOR_ALREADY_ENROLLED: 409,
  MFA_FACTOR_NOT_VERIFIED: 409,
  MFA_NOT_ENABLED: 409,
  PASSKEY_VERIFICATION_FAILED: 401,
  PASSKEY_COUNTER_INVALID: 401,
  PASSKEY_ALREADY_REGISTERED: 409,
  PASSKEY_LIMIT_REACHED: 409,
  PASSKEY_NOT_FOUND: 404,
  LAST_LOGIN_METHOD: 409,
  OAUTH_STATE_INVALID: 400,
  OAUTH_FAILED: 401,
  OAUTH_EMAIL_NOT_VERIFIED: 403,
  ACCOUNT_LINK_REQUIRED: 409,
  IDENTITY_ALREADY_LINKED: 409,
  IDENTITY_NOT_FOUND: 404,
}

describe('errors of the authentication routes', () => {
  it.each(Object.entries(STATUSES) as [AuthRouteErrorCode, number][])(
    '%s: the code in `error`, a sentence in `message`',
    (code, status) => {
      const error = authRouteError(code)

      expect(error).toBeInstanceOf(HttpError)
      expect(error.toJSON()).toEqual({
        status,
        error: code,
        message: expect.stringMatching(/^[A-Z][^_]+\.$/),
      })
    }
  )
})
