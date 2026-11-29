import { AuthError } from '../core/errors.js'
import type { FirstFactor } from '../core/flow.js'
import { sha256 } from '../core/secrets.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import { normalizeEmail, NO_REQUEST, type AccountsKit } from './shared.js'

/** A login completed by a service. */
export interface LoginResult {
  status: 'authenticated'
  userId: string
  tokens: IssuedTokens
}

/**
 * Starts the session of a first factor other than the password: the
 * account gate, `clients.isUserRoleAllowed` (with `role: undefined`),
 * `beforeSession`, then the session and the login events. Throws an
 * `AuthError`: `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED`,
 * `CLIENT_NOT_ALLOWED`, or `SESSION_REJECTED` (the answer of
 * `beforeSession` as `cause`).
 */
export const completeLogin = async (
  kit: AccountsKit,
  factor: Omit<FirstFactor, 'username' | 'status'>,
  input: { identifier: string; meta: RequestMeta | undefined }
): Promise<LoginResult> => {
  const { settings, run, flow } = kit
  const meta = input.meta ?? NO_REQUEST
  const identifierHash = await sha256(normalizeEmail(input.identifier))
  const clients = settings.clients

  if (
    factor.clientId !== undefined &&
    clients?.isUserRoleAllowed &&
    !clients.isUserRoleAllowed({
      userId: factor.userId,
      role: undefined,
      clientId: factor.clientId,
    })
  ) {
    await run({ meta }, (_provider, record) =>
      record({
        type: 'login.failed',
        userId: factor.userId,
        method: factor.method,
        reason: 'invalid_role',
        identifierHash,
      })
    )
    throw new AuthError('CLIENT_NOT_ALLOWED')
  }

  const outcome = await flow.complete(
    factor,
    { meta },
    (_provider, record, issued) =>
      record({
        type: 'login.succeeded',
        userId: factor.userId,
        sessionId: issued.sessionId,
        method: factor.method,
        clientId: factor.clientId,
      })
  )
  if (outcome.status === 'rejected') {
    const { reason } = outcome
    if (reason) {
      await run({ meta }, (_provider, record) =>
        record({
          type: 'login.failed',
          userId: factor.userId,
          method: factor.method,
          reason,
          identifierHash,
        })
      )
    }
    throw outcome.error
  }
  return {
    status: 'authenticated',
    userId: factor.userId,
    tokens: outcome.tokens,
  }
}
