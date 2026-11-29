import type { Logger } from '@dotpress/core'
import type { MfaChallenge } from '../mfa/types.js'
import type {
  AccountStatus,
  AmrValue,
  AuthAccount,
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
  | 'account_suspended'
  | 'account_disabled'
  | 'email_not_verified'
  | 'sso_required'

export type FlowOutcome =
  | { status: 'authenticated'; tokens: IssuedTokens }
  /** A second factor is required: `/auth/mfa/verify` starts the session. */
  | { status: 'mfa_required'; challenge: MfaChallenge }
  | {
      status: 'rejected'
      /**
       * `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED`, `EMAIL_NOT_VERIFIED`,
       * `MFA_ENROLLMENT_REQUIRED`, or `SESSION_REJECTED` with the `reason`
       * of `beforeSession` in `data`.
       */
      error: AuthError
      /** Set when the account gate rejected the login. */
      reason?: GateReason
    }

/** What decides whether a login needs a second factor. */
export interface SecondFactorCheck {
  factor: FirstFactor
  account: AuthAccount | undefined
  status: AccountStatus
  /** Asked by `beforeSession`. */
  requested: boolean
  trustedDeviceToken: string | undefined
  meta: RequestMeta
}

/** Decides whether a login needs a second factor (`mfa`). */
export interface SecondFactorGate {
  /**
   * A challenge when the login needs a second factor, or `undefined`.
   * Throws `MFA_ENROLLMENT_REQUIRED` when it needs one the user cannot
   * pass.
   */
  check(input: SecondFactorCheck): Promise<MfaChallenge | undefined>
}

export interface FlowContext {
  meta: RequestMeta
  logger?: Logger
  /** Presented by the client: skips the second factor while valid. */
  trustedDeviceToken?: string
  /** The second factor was passed: the session starts. */
  mfaPassed?: boolean
}

/**
 * Completes an authentication after its first factor:
 *
 * 1. first factor (password…), by the caller;
 * 2. account gate: suspended and disabled accounts are rejected;
 * 3. `beforeSession`;
 * 4. second factor, with `mfa`: a challenge instead of a session;
 * 5. session: record, tokens, `session.created`, and the events of the
 *    caller (`onSession`), in one step.
 */
export interface AuthenticationFlow {
  complete(
    factor: FirstFactor,
    context: FlowContext,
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

/** Methods that SSO enforcement lets through. */
const EXEMPT_FROM_SSO: ReadonlySet<AuthMethod> = new Set([
  'sso',
  'impersonation',
  'token',
])

export const createAuthenticationFlow = (
  settings: ResolvedAuthOptions,
  sessions: SessionService,
  run: RunStep,
  secondFactor: SecondFactorGate | undefined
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

    // SSO enforcement: the domain of the address logs in with its IdP.
    if (
      settings.sso?.discover &&
      account?.email &&
      !EXEMPT_FROM_SSO.has(factor.method)
    ) {
      const discovery = await settings.sso.discover(account.email)
      if (discovery?.enforced) {
        return {
          status: 'rejected',
          error: new AuthError('SSO_REQUIRED', {
            data: { connectionId: discovery.connectionId },
          }),
          reason: 'sso_required',
        }
      }
    }

    const decision = await settings.beforeSession?.({
      userId: factor.userId,
      method: factor.method,
      amr: factor.amr,
      clientId: factor.clientId,
      account,
      meta: context.meta,
    })
    if (decision && 'reject' in decision) {
      if (typeof decision.reject !== 'string' || decision.reject === '') {
        throw new TypeError(
          'beforeSession(): reject must be a non-empty string.'
        )
      }
      return {
        status: 'rejected',
        error: new AuthError('SESSION_REJECTED', {
          data: { reason: decision.reject },
        }),
      }
    }
    const requested = decision?.requireMfa === true
    if (requested && !secondFactor) {
      throw new TypeError(
        'beforeSession(): requireMfa needs the mfa setting of createAuth().'
      )
    }

    if (secondFactor && !context.mfaPassed) {
      try {
        const challenge = await secondFactor.check({
          factor,
          account,
          status,
          requested,
          trustedDeviceToken: context.trustedDeviceToken,
          meta: context.meta,
        })
        if (challenge) return { status: 'mfa_required', challenge }
      } catch (error) {
        if (error instanceof AuthError) return { status: 'rejected', error }
        throw error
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
