import type { Logger } from '@dotpress/core'
import type {
  AccountStatus,
  AmrValue,
  AuthMethod,
  DataProvider,
  IssuedTokens,
  RequestMeta,
  ResolvedAuthOptions,
} from '../types.js'
import { AuthError } from './errors.js'
import type { RecordEvent, RunStep } from './events.js'
import type { SessionService } from './session-service.js'

/** A first factor that succeeded: who, and how. */
export interface FirstFactor {
  userId: string
  /** Written in the token with the `usernameClaim` setting only. */
  username?: string
  /** Client of the session (`client_id` claim). */
  clientId: string | undefined
  method: AuthMethod
  amr: readonly AmrValue[]
  /**
   * Account status read by the first factor (`UserIdentifiers.status`),
   * used without `users.findAccount()`.
   */
  status?: AccountStatus
}

type GateReason =
  'account_suspended' | 'account_disabled' | 'email_not_verified'

export type FlowOutcome =
  | { status: 'authenticated'; tokens: IssuedTokens }
  | {
      status: 'rejected'
      /**
       * `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED`, or
       * `SESSION_REJECTED` with the `reason` of `beforeSession` in `data`.
       */
      error: AuthError
      /** Set when the account gate rejected the login. */
      reason?: GateReason
    }

/**
 * Completes an authentication after its first factor:
 *
 * 1. first factor (password…), by the caller;
 * 2. account gate: suspended and disabled accounts are rejected;
 * 3. `beforeSession`;
 * 4. session: record, tokens, `session.created`, and the events of the
 *    caller (`onSession`), in one step.
 */
export interface AuthenticationFlow {
  complete(
    factor: FirstFactor,
    context: { meta: RequestMeta; logger?: Logger },
    onSession?: (
      provider: DataProvider,
      record: RecordEvent,
      tokens: IssuedTokens
    ) => Promise<void>
  ): Promise<FlowOutcome>
}

const GATE: Partial<
  Record<
    AccountStatus,
    {
      code: 'ACCOUNT_SUSPENDED' | 'ACCOUNT_DISABLED' | 'EMAIL_NOT_VERIFIED'
      reason: GateReason
    }
  >
> = {
  suspended: { code: 'ACCOUNT_SUSPENDED', reason: 'account_suspended' },
  disabled: { code: 'ACCOUNT_DISABLED', reason: 'account_disabled' },
}

const UNVERIFIED = {
  code: 'EMAIL_NOT_VERIFIED',
  reason: 'email_not_verified',
} as const

export const createAuthenticationFlow = (
  settings: ResolvedAuthOptions,
  sessions: SessionService,
  run: RunStep
): AuthenticationFlow => ({
  async complete(factor, context, onSession) {
    // Account gate: only after a valid first factor, so that the state of
    // an account is never revealed to who does not own it. A user that
    // `users.findAccount()` does not know counts as disabled.
    const users = settings.dataProvider.users
    const account = users?.findAccount
      ? await users.findAccount(factor.userId)
      : undefined
    const status: AccountStatus = users?.findAccount
      ? (account?.status ?? 'disabled')
      : (factor.status ?? 'active')
    // An unverified email blocks password logins only: the other first
    // factors (links sent by email…) prove the address.
    const gate =
      status === 'unverified' &&
      settings.emailVerification?.required &&
      factor.method === 'password'
        ? UNVERIFIED
        : GATE[status]
    if (gate) {
      return {
        status: 'rejected',
        error: new AuthError(gate.code),
        reason: gate.reason,
      }
    }

    const rejected = await settings.beforeSession?.({
      userId: factor.userId,
      method: factor.method,
      amr: factor.amr,
      clientId: factor.clientId,
      account,
      meta: context.meta,
    })
    if (rejected) {
      if (typeof rejected.reject !== 'string' || rejected.reject === '') {
        throw new TypeError(
          'beforeSession(): reject must be a non-empty string.'
        )
      }
      return {
        status: 'rejected',
        error: new AuthError('SESSION_REJECTED', {
          data: { reason: rejected.reject },
        }),
      }
    }

    const tokens = await run(context, async (provider, record) => {
      const issued = await sessions.start(
        {
          userId: factor.userId,
          username: factor.username,
          clientId: factor.clientId,
          method: factor.method,
          amr: factor.amr,
          meta: context.meta,
        },
        provider,
        record
      )
      await onSession?.(provider, record, issued)
      return issued
    })
    return { status: 'authenticated', tokens }
  },
})
