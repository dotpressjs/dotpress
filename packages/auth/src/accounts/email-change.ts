import { AuthError } from '../core/errors.js'
import { sha256 } from '../core/secrets.js'
import type { RequestMeta } from '../types.js'
import {
  consumeLinkToken,
  findLinkToken,
  issueLinkToken,
  normalizeEmail,
  type AccountsKit,
  type ServiceContext,
} from './shared.js'

export interface EmailChangeService {
  /**
   * Sends a confirmation link to the new address. Checking the identity
   * of the user (current password, recent authentication) is the
   * caller's: the route does it. Nothing is sent when another account
   * uses the address. Throws `ACCOUNT_NOT_FOUND`, or `PROVIDER_UNAVAILABLE`
   * when the link cannot be delivered.
   */
  request(
    input: {
      userId: string
      newEmail: string
      redirectTo?: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Sets the new address with the token of its link
   * (`users.setEmail()`), revokes every session
   * (`emailChange.revokeSessions`), and notifies the old address. Throws
   * `INVALID_TOKEN`, or `EMAIL_TAKEN` when another account took the
   * address meanwhile.
   */
  confirm(
    input: { token: string; meta?: RequestMeta; locale?: string },
    context?: ServiceContext
  ): Promise<{ status: 'email_changed'; userId: string }>
}

export const createEmailChangeService = (
  kit: AccountsKit
): EmailChangeService => ({
  async request(input, context = {}) {
    const { settings, runWithMessages, link } = kit
    const users = settings.dataProvider.users!
    const account = await users.findAccount!(input.userId)
    if (!account) throw new AuthError('ACCOUNT_NOT_FOUND')
    const newEmail = normalizeEmail(input.newEmail)
    const taken = await users.findByEmail!(newEmail)
    if (taken) return

    await runWithMessages(
      { ...context, meta: input.meta, locale: input.locale },
      async (provider, record, outbox) => {
        const { token, expiresAt } = await issueLinkToken(provider.tokens!, {
          purpose: 'email_change',
          userId: account.userId,
          identifier: newEmail,
          ttl: settings.emailChange!.ttl,
        })
        await record({
          type: 'user.email_change_requested',
          userId: account.userId,
          newEmailHash: await sha256(newEmail),
        })
        await outbox.add({
          type: 'email_change',
          to: newEmail,
          userId: account.userId,
          url: link('email_change', token, input.redirectTo),
          token,
          expiresAt,
        })
      }
    )
  },

  async confirm(input, context = {}) {
    const { settings, runWithMessages, sessions } = kit
    const options = settings.emailChange!
    const userId = await runWithMessages(
      { ...context, meta: input.meta, locale: input.locale, background: true },
      async (provider, record, outbox) => {
        const { stored, account } = await findLinkToken(
          provider,
          input.token,
          'email_change'
        )
        const newEmail = stored.identifier!
        await consumeLinkToken(provider, input.token, 'email_change')
        const changed = await provider.users!.setEmail!(
          account.userId,
          newEmail
        )
        if (changed === 'taken') throw new AuthError('EMAIL_TAKEN')
        if (options.revokeSessions) {
          await sessions.revokeAll(
            provider,
            record,
            account.userId,
            'email_changed'
          )
        }
        await record({ type: 'user.email_changed', userId: account.userId })
        if (options.notifyOldAddress && account.email !== undefined) {
          await outbox.add({
            type: 'email_changed',
            to: account.email,
            userId: account.userId,
            newEmail,
          })
        }
        return account.userId
      }
    )
    return { status: 'email_changed', userId }
  },
})
