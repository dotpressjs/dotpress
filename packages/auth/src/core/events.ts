import type { Logger } from '@dotpress/core'
import type { MfaFactorType, MfaMethod } from '../mfa/types.js'
import type { PasskeyDeviceType } from '../passkeys/types.js'
import type {
  AmrValue,
  AuthMethod,
  DataProvider,
  RequestMeta,
  ResolvedAuthOptions,
  SessionRevocationReason,
} from '../types.js'

/** Fields of every event. Events never carry a secret, a token or a code. */
interface EventBase {
  occurredAt: Date
  userId?: string
  /** Session (`sid` claim of the tokens). */
  sessionId?: string
  /** Request that triggered the event; missing for service calls. */
  meta?: RequestMeta
}

export interface LoginSucceededEvent extends EventBase {
  type: 'login.succeeded'
  userId: string
  sessionId: string
  method: AuthMethod
  /** `clientId` sent at login, if any. */
  clientId: string | undefined
}

export type LoginFailureReason =
  | 'unknown_user'
  | 'invalid_password'
  | 'invalid_role'
  | 'locked'
  /** Valid password: the account gate rejected the login. */
  | 'account_suspended'
  | 'account_disabled'
  | 'email_not_verified'
  /** The address logs in with SSO (`SSO_REQUIRED`). */
  | 'sso_required'

export interface LoginFailureEvent extends EventBase {
  type: 'login.failed'
  method: AuthMethod
  reason: LoginFailureReason
  /** SHA-256 of the normalized username: correlates without storing it. */
  identifierHash: string
}

/** A login rate limit counter crossed its limit. */
export interface LoginLockedEvent extends EventBase {
  type: 'login.locked'
  identifierHash: string
}

/** A password hash upgraded at login. */
export interface PasswordRehashedEvent extends EventBase {
  type: 'password.rehashed'
  userId: string
  fromHasher: string
  toHasher: string
}

export interface SessionCreatedEvent extends EventBase {
  type: 'session.created'
  userId: string
  sessionId: string
  method: AuthMethod
  amr: readonly AmrValue[]
  /** Impersonation: the user acting. */
  actorId?: string
  /** Absolute end of the session, when a timeout applies. */
  expiresAt?: Date
}

export interface SessionRevokedEvent extends EventBase {
  type: 'session.revoked'
  /** Missing when a session is revoked by id without the `sessions` store. */
  userId?: string
  sessionId: string
  reason: SessionRevocationReason
}

/** Sessions of a user revoked: every one, or every one but the current. */
export interface SessionRevokedAllEvent extends EventBase {
  type: 'session.revoked_all'
  userId: string
  reason: SessionRevocationReason
  /** Sessions revoked, with the `sessions` store. */
  count?: number
  /** The session kept. */
  exceptSessionId?: string
}

/** A used refresh token presented again: its session is revoked. */
export interface SessionTokenReuseDetectedEvent extends EventBase {
  type: 'session.token_reuse_detected'
  userId: string
  /** `jti` of the access token the reused refresh token was issued with. */
  accessTokenId: string
}

/** An account created by a sign-up. */
export interface UserSignedUpEvent extends EventBase {
  type: 'user.signed_up'
  userId: string
  method: AuthMethod
  /** Provider of an OAuth sign-up. */
  provider?: string
}

export interface UserEmailVerifiedEvent extends EventBase {
  type: 'user.email_verified'
  userId: string
}

/** A reset link sent: only for existing accounts. */
export interface PasswordResetRequestedEvent extends EventBase {
  type: 'password.reset_requested'
  userId: string
}

export interface PasswordResetEvent extends EventBase {
  type: 'password.reset'
  userId: string
}

export interface PasswordChangedEvent extends EventBase {
  type: 'password.changed'
  userId: string
  via: 'change' | 'reset'
}

export interface UserEmailChangeRequestedEvent extends EventBase {
  type: 'user.email_change_requested'
  userId: string
  /** SHA-256 of the new address, normalized. */
  newEmailHash: string
}

/** The addresses are the data of the app: the event carries none. */
export interface UserEmailChangedEvent extends EventBase {
  type: 'user.email_changed'
  userId: string
}

/**
 * A login link sent. Without `userId` for an address without account
 * (`magicLink.signUp`).
 */
export interface MagicLinkRequestedEvent extends EventBase {
  type: 'magic_link.requested'
}

/** A login needs a second factor, or a step-up code was sent. */
export interface MfaChallengeCreatedEvent extends EventBase {
  type: 'mfa.challenge_created'
  userId: string
  kind: 'login' | 'step_up'
}

export interface MfaSucceededEvent extends EventBase {
  type: 'mfa.succeeded'
  userId: string
  method: MfaMethod
  factorId: string | undefined
}

/** A wrong code of a second factor. */
export interface MfaFailedEvent extends EventBase {
  type: 'mfa.failed'
  userId: string
  method: MfaMethod
  factorId: string | undefined
}

/** A factor confirmed. */
export interface MfaFactorAddedEvent extends EventBase {
  type: 'mfa.factor_added'
  userId: string
  factorId: string
  factorType: MfaFactorType
}

export interface MfaFactorRemovedEvent extends EventBase {
  type: 'mfa.factor_removed'
  userId: string
  factorId: string
  factorType: MfaFactorType
}

export interface MfaPrimaryChangedEvent extends EventBase {
  type: 'mfa.primary_changed'
  userId: string
  factorId: string
}

export interface MfaRecoveryCodeUsedEvent extends EventBase {
  type: 'mfa.recovery_code_used'
  userId: string
  /** Unused codes left. */
  remaining: number
}

export interface MfaRecoveryCodesRegeneratedEvent extends EventBase {
  type: 'mfa.recovery_codes_regenerated'
  userId: string
}

export interface TrustedDeviceCreatedEvent extends EventBase {
  type: 'trusted_device.created'
  userId: string
  deviceId: string
}

/**
 * Trusted devices revoked: one (`deviceId`), or every device of the user
 * (`count`), by the user or after a change of factors or password.
 */
export interface TrustedDeviceRevokedEvent extends EventBase {
  type: 'trusted_device.revoked'
  userId: string
  deviceId: string | undefined
  count: number
  reason: 'user' | 'factors_changed' | 'password_changed'
}

/** A session authenticated again: password or second factor. */
export interface SessionStepUpEvent extends EventBase {
  type: 'session.step_up'
  userId: string
  sessionId: string
  method: 'password' | MfaMethod
}

export interface PasskeyRegisteredEvent extends EventBase {
  type: 'passkey.registered'
  userId: string
  passkeyId: string
  deviceType: PasskeyDeviceType
  backedUp: boolean
}

export interface PasskeyRemovedEvent extends EventBase {
  type: 'passkey.removed'
  userId: string
  passkeyId: string
}

/**
 * A passkey signed with a counter lower than or equal to the stored one:
 * a cloned authenticator. The login is refused.
 */
export interface PasskeyCounterInvalidEvent extends EventBase {
  type: 'passkey.counter_invalid'
  userId: string
  passkeyId: string
}

/** A provider account linked to a user: by a link flow, or by email. */
export interface IdentityLinkedEvent extends EventBase {
  type: 'identity.linked'
  userId: string
  identityId: string
  provider: string
}

export interface IdentityUnlinkedEvent extends EventBase {
  type: 'identity.unlinked'
  userId: string
  identityId: string
  provider: string
}

export interface SsoLoginSucceededEvent extends EventBase {
  type: 'sso.login_succeeded'
  userId: string
  connectionId: string
}

/** A refused SSO login: invalid answer of the IdP, or `resolveUser`. */
export interface SsoLoginFailedEvent extends EventBase {
  type: 'sso.login_failed'
  connectionId: string
  /** Error code: `SSO_ASSERTION_INVALID`, `SSO_REJECTED`… */
  reason: string
}

export type AuthEvent =
  | LoginSucceededEvent
  | LoginFailureEvent
  | LoginLockedEvent
  | PasswordRehashedEvent
  | SessionCreatedEvent
  | SessionRevokedEvent
  | SessionRevokedAllEvent
  | SessionTokenReuseDetectedEvent
  | UserSignedUpEvent
  | UserEmailVerifiedEvent
  | PasswordResetRequestedEvent
  | PasswordResetEvent
  | PasswordChangedEvent
  | UserEmailChangeRequestedEvent
  | UserEmailChangedEvent
  | MagicLinkRequestedEvent
  | MfaChallengeCreatedEvent
  | MfaSucceededEvent
  | MfaFailedEvent
  | MfaFactorAddedEvent
  | MfaFactorRemovedEvent
  | MfaPrimaryChangedEvent
  | MfaRecoveryCodeUsedEvent
  | MfaRecoveryCodesRegeneratedEvent
  | TrustedDeviceCreatedEvent
  | TrustedDeviceRevokedEvent
  | SessionStepUpEvent
  | PasskeyRegisteredEvent
  | PasskeyRemovedEvent
  | PasskeyCounterInvalidEvent
  | IdentityLinkedEvent
  | IdentityUnlinkedEvent
  | SsoLoginSucceededEvent
  | SsoLoginFailedEvent

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never

/** An event before its common fields are set. */
export type AuthEventInput = DistributiveOmit<AuthEvent, 'occurredAt' | 'meta'>

/** Request of a step: its metadata and its logger, when there is one. */
export interface StepContext {
  meta?: RequestMeta
  logger?: Logger
}

export type RecordEvent = (event: AuthEventInput) => Promise<void>

/**
 * Runs a step: its writes and its events go through one transaction when
 * `dataProvider.transaction()` is defined. `onEvent` is called after it,
 * once committed.
 */
export type RunStep = <T>(
  context: StepContext,
  step: (provider: DataProvider, record: RecordEvent) => Promise<T>
) => Promise<T>

export const createStepRunner = (settings: ResolvedAuthOptions): RunStep => {
  const notify = async (event: AuthEvent, logger: Logger | undefined) => {
    try {
      await settings.onEvent?.(event)
    } catch (error) {
      // Best effort: the step is committed.
      logger?.warn({ err: error, event: event.type }, 'auth: onEvent failed')
    }
  }

  return async (context, step) => {
    const events: AuthEvent[] = []
    const body = (provider: DataProvider) =>
      step(provider, async (input) => {
        const event = {
          ...input,
          occurredAt: new Date(),
          ...(context.meta && { meta: context.meta }),
        } as AuthEvent
        await provider.recordEvent?.(event)
        events.push(event)
      })

    const { dataProvider } = settings
    const result = dataProvider.transaction
      ? await dataProvider.transaction(body)
      : await body(dataProvider)
    for (const event of events) await notify(event, context.logger)
    return result
  }
}
