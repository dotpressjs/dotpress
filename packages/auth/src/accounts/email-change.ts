import { AuthError } from '../core/errors.js'
import { sha256 } from '../core/secrets.js'
import { assertRecentSecondFactor } from '../mfa/engine.js'
import { revokeTrustedDevices } from '../mfa/service.js'
import type { RequestMeta } from '../types.js'
import {
  assertNoSsoEnforcement,
  consumeLinkToken,
  findLinkToken,
  invalidatePendingTokens,
  issueLinkToken,
  normalizeEmail,
  type AccountsKit,
  type ServiceContext,
} from './shared.js'

export interface EmailChangeService {
  /**
   * Sends a confirmation link to the new address, and a notice to the
   * current one (`emailChange.notifyOldAddress`). Checking the identity
   * of the user (current password, recent authentication) is the
   * caller's: the route does it. A user with a second factor needs one
   * within 10 minutes (`mfaVerifiedAt`, see `mfa`): the email factor and
   * the links follow the address. Nothing is sent when another account
   * uses the address. Throws `ACCOUNT_NOT_FOUND`, `MFA_REQUIRED`
   * (`data.maxAgeSeconds`), `SSO_REQUIRED` when the current or the new
   * address belongs to a domain that logs in with SSO (`enforced`), or
   * `PROVIDER_UNAVAILABLE` when the messages cannot be delivered.
   */
  request(
    input: {
      userId: string
      newEmail: string
      redirectTo?: string
      /**
       * Last second factor of the session (`mfaVerifiedAt`, or `authTime`
       * of a session whose `amr` has `mfa`).
       */
      mfaVerifiedAt?: Date
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Sets the new address with the token of its link
   * (`users.setEmail()`), invalidates the pending links and challenges,
   * revokes the trusted devices and every session
   * (`emailChange.revokeSessions`), and notifies the old address.
   * `userId` is the user of the session that confirms: a link asked for
   * another account throws `INVALID_TOKEN` (someone may ask the address
   * of the reader for their own account). Throws `INVALID_TOKEN`,
   * `SSO_REQUIRED` (see `request()`), or `EMAIL_TAKEN` when another
   * account took the address meanwhile.
   */
  confirm(
    input: {
      token: string
      userId: string
      meta?: RequestMeta
      locale?: string
    },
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
    await assertRecentSecondFactor(
      settings,
      account.userId,
      input.mfaVerifiedAt
    )
    const newEmail = normalizeEmail(input.newEmail)
    // An account of an enforced domain keeps its address: another one
    // would take it out of its IdP.
    if (account.email !== undefined) {
      await assertNoSsoEnforcement(settings, normalizeEmail(account.email))
    }
    await assertNoSsoEnforcement(settings, newEmail)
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
        // The owner of the current mailbox learns it before the change.
        if (settings.emailChange!.notifyOldAddress && account.email) {
          await outbox.add({
            type: 'email_change_requested',
            to: account.email,
            userId: account.userId,
            newEmail,
          })
        }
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
        // The link of another account (asked by someone else for the
        // address of this user) changes nothing, and stays valid.
        if (account.userId !== input.userId) {
          throw new AuthError('INVALID_TOKEN')
        }
        const newEmail = stored.identifier!
        if (account.email !== undefined) {
          await assertNoSsoEnforcement(settings, normalizeEmail(account.email))
        }
        await assertNoSsoEnforcement(settings, newEmail)
        await consumeLinkToken(provider, input.token, 'email_change')
        const changed = await provider.users!.setEmail!(
          account.userId,
          newEmail
        )
        if (changed === 'taken') throw new AuthError('EMAIL_TAKEN')
        // The links sent to the old address, and the challenges, end.
        await invalidatePendingTokens(provider, account.userId)
        // The email factor now sends its codes to the new address: the
        // devices that skip the second factor end.
        await revokeTrustedDevices(
          provider,
          record,
          account.userId,
          'factors_changed'
        )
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
