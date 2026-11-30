import { AuthError } from '../core/errors.js'
import { hasSecondFactor } from '../mfa/engine.js'
import { revokeTrustedDevices } from '../mfa/service.js'
import type { RequestMeta } from '../types.js'
import {
  assertPassword,
  invalidatePendingTokens,
  type AccountsKit,
  type ServiceContext,
} from './shared.js'

export interface PasswordChangeInput {
  userId: string
  currentPassword: string
  newPassword: string
  /** The session kept; the other sessions of the user are revoked. */
  sessionId?: string
  meta?: RequestMeta
  locale?: string
  /**
   * Last second factor of the session (`mfaVerifiedAt`, or `authTime` of
   * a session whose `amr` has `mfa`): with `password.changeRequiresMfa`,
   * a user with factors needs one within 10 minutes.
   */
  mfaVerifiedAt?: Date
}

/** Age of the second factor that allows a password change. */
const CHANGE_MFA_MAX_AGE = 10 * 60 * 1000

/**
 * Changes the password of a user, after checking the current one: the
 * other sessions and the trusted devices are revoked (`password_changed`),
 * the pending links and challenges invalidated, and the user notified
 * (`password_changed` message, with `messages`). Throws
 * `ACCOUNT_NOT_FOUND`, `PASSWORD_NOT_SET`, `INVALID_PASSWORD`,
 * `WEAK_PASSWORD` or `MFA_REQUIRED` (a second factor or a passkey, none
 * proven in the last 10 minutes).
 */
export type ChangePassword = (
  input: PasswordChangeInput,
  context?: ServiceContext
) => Promise<void>

export const createPasswordChange =
  (kit: AccountsKit): ChangePassword =>
  async (input, context = {}) => {
    const { settings, passwords, runWithMessages, sessions } = kit
    const users = settings.dataProvider.users
    if (!users?.findAccount || !users.setPasswordHash) {
      throw new TypeError(
        'auth.passwords.change() needs dataProvider.users.findAccount() and dataProvider.users.setPasswordHash().'
      )
    }
    const account = await users.findAccount(input.userId)
    const userId = input.userId
    if (!account) throw new AuthError('ACCOUNT_NOT_FOUND')
    if (!account.passwordHash) throw new AuthError('PASSWORD_NOT_SET')
    if (
      !(await passwords.verify(input.currentPassword, account.passwordHash))
    ) {
      throw new AuthError('INVALID_PASSWORD')
    }
    if (await passwords.verify(input.newPassword, account.passwordHash)) {
      throw new AuthError('WEAK_PASSWORD', {
        data: { rule: 'same_as_current' },
      })
    }
    await assertPassword(passwords, input.newPassword, account.email)
    if (
      settings.mfa &&
      settings.password.changeRequiresMfa &&
      (input.mfaVerifiedAt === undefined ||
        Date.now() - input.mfaVerifiedAt.getTime() > CHANGE_MFA_MAX_AGE) &&
      (await hasSecondFactor(settings, userId))
    ) {
      throw new AuthError('MFA_REQUIRED')
    }
    const passwordHash = await passwords.hash(input.newPassword)

    await runWithMessages(
      { ...context, meta: input.meta, locale: input.locale, background: true },
      async (provider, record, outbox) => {
        await provider.users!.setPasswordHash!(userId, passwordHash)
        // The links and challenges opened before the change end.
        await invalidatePendingTokens(provider, userId)
        // Without the sessions store, sessions cannot be singled out: every
        // one is revoked, the current one included.
        const keep = provider.sessions ? input.sessionId : undefined
        await sessions.revokeAll(provider, record, userId, 'password_changed', {
          ...(keep !== undefined && { exceptSessionId: keep }),
        })
        await record({ type: 'password.changed', userId, via: 'change' })
        await revokeTrustedDevices(provider, record, userId, 'password_changed')
        if (account.email !== undefined && settings.messages) {
          await outbox.add({
            type: 'password_changed',
            to: account.email,
            userId,
          })
        }
      }
    )
  }
