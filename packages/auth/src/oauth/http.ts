import { errors as joseErrors } from 'jose'
import {
  AuthorizationResponseError,
  OperationProcessingError,
  ResponseBodyError,
  UnsupportedOperationError,
  WWWAuthenticateChallengeError,
} from 'oauth4webapi'
import { AuthError } from '../core/errors.js'

/**
 * The fetch of a provider or an IdP: network errors and 5xx answers throw
 * `PROVIDER_UNAVAILABLE`.
 */
export const reachable =
  (base: typeof fetch | undefined): typeof fetch =>
  async (input, init) => {
    let response: Response
    try {
      response = await (base ?? globalThis.fetch)(input, init)
    } catch (cause) {
      throw new AuthError('PROVIDER_UNAVAILABLE', { cause })
    }
    if (response.status >= 500) throw new AuthError('PROVIDER_UNAVAILABLE')
    return response
  }

/**
 * The cause of a failed flow (`OAUTH_FAILED`, `SSO_ASSERTION_INVALID`):
 * the errors of `oauth4webapi` and `jose` become plain errors that carry
 * neither tokens nor claims.
 */
export const protocolErrorCause = (error: unknown): unknown => {
  if (
    error instanceof AuthorizationResponseError ||
    error instanceof ResponseBodyError
  ) {
    return new Error(`${error.message}: ${error.error}`)
  }
  if (
    error instanceof OperationProcessingError ||
    error instanceof UnsupportedOperationError ||
    error instanceof WWWAuthenticateChallengeError ||
    error instanceof joseErrors.JOSEError
  ) {
    return new Error(error.message)
  }
  return error
}
