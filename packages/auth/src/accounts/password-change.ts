import { AuthError } from '../core/errors.js'
import type { RequestMeta } from '../types.js'
import {
  assertPassword,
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
}

/**
 * Changes the password of a user, after checking the current one: the
 * other sessions are revoked (`password_changed`), and the user notified
 * (`password_changed` message, with `messages`). Throws
 * `ACCOUNT_NOT_FOUND`, `PASSWORD_NOT_SET`, `INVALID_PASSWORD` or
 * `WEAK_PASSWORD`.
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
    const passwordHash = await passwords.hash(input.newPassword)

    const { userId } = account
    await runWithMessages(
      { ...context, meta: input.meta, locale: input.locale, background: true },
      async (provider, record, outbox) => {
        await provider.users!.setPasswordHash!(userId, passwordHash)
        // Without the sessions store, sessions cannot be singled out: every
        // one is revoked, the current one included.
        const keep = provider.sessions ? input.sessionId : undefined
        await sessions.revokeAll(provider, record, userId, 'password_changed', {
          ...(keep !== undefined && { exceptSessionId: keep }),
        })
        await record({ type: 'password.changed', userId, via: 'change' })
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
