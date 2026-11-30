import { AuthError } from '../core/errors.js'
import { revokeTrustedDevices } from '../mfa/service.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
  assertNoSsoEnforcement,
  assertPassword,
  claimUnverifiedAccount,
  consumeLinkToken,
  createAnswerTiming,
  findLinkToken,
  invalidatePendingTokens,
  issueLinkToken,
  normalizeEmail,
  NO_REQUEST,
  type ServiceContext,
  type AccountsKit,
} from './shared.js'

export interface PasswordResetResult {
  status: 'password_reset'
  userId: string
  /** With `passwordReset.autoLogin`: the session started. */
  tokens: IssuedTokens | undefined
}

export interface PasswordResetService {
  /**
   * Sends a reset link to the address of an account, and invalidates the
   * previous ones. Does nothing for an unknown address, in a comparable
   * time: the caller answers the same.
   */
  request(
    input: {
      email: string
      redirectTo?: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Sets a new password with the token of a reset link, invalidates the
   * pending links and challenges, revokes every session
   * (`passwordReset.revokeSessions`), and notifies the user. An
   * unverified account is claimed first (see `claimUnverifiedAccount()`):
   * the credentials set before the proof of the address are removed.
   * Throws `INVALID_TOKEN` (also for a link sent to a previous address of
   * the account) or `WEAK_PASSWORD`; a weak password leaves the token
   * usable.
   */
  complete(
    input: {
      token: string
      password: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<PasswordResetResult>
}

export const createPasswordResetService = (
  kit: AccountsKit
): PasswordResetService => {
  const timing = createAnswerTiming()

  return {
    async request(input, options = {}) {
      const { settings, runWithMessages, link } = kit
      const email = normalizeEmail(input.email)
      await assertNoSsoEnforcement(settings, email)
      const account = await settings.dataProvider.users!.findByEmail!(email)
      if (!account) {
        await timing.imitate()
        return
      }
      await timing.measure(() =>
        runWithMessages(
          { ...options, meta: input.meta, locale: input.locale },
          async (provider, record, outbox) => {
            const { token, expiresAt } = await issueLinkToken(
              provider.tokens!,
              {
                purpose: 'password_reset',
                userId: account.userId,
                identifier: email,
                ttl: settings.passwordReset!.ttl,
              }
            )
            await record({
              type: 'password.reset_requested',
              userId: account.userId,
            })
            await outbox.add({
              type: 'password_reset',
              to: email,
              userId: account.userId,
              url: link('password_reset', token, input.redirectTo),
              token,
              expiresAt,
            })
          }
        )
      )
    },

    async complete(input, options = {}) {
      const { settings, runWithMessages, passwords, sessions, flow } = kit
      const reset = settings.passwordReset!
      // The notice of the change does not delay the answer, and its failure
      // does not fail a reset already committed.
      const context = {
        ...options,
        meta: input.meta,
        locale: input.locale,
        background: true,
      }

      // The policy is checked before the token is consumed: a rejected
      // password leaves the link usable.
      const { stored, account } = await findLinkToken(
        settings.dataProvider,
        input.token,
        'password_reset'
      )
      // A link sent to a previous address does not reset the password.
      if (
        account.email === undefined ||
        normalizeEmail(account.email) !== stored.identifier
      ) {
        throw new AuthError('INVALID_TOKEN')
      }
      await assertPassword(passwords, input.password, account.email)
      const passwordHash = await passwords.hash(input.password)

      const userId = account.userId
      await runWithMessages(context, async (provider, record, outbox) => {
        await consumeLinkToken(provider, input.token, 'password_reset')
        // The link proves the address: what was set on an unverified
        // account before goes, then the new password is set.
        const claimed = await claimUnverifiedAccount(
          kit,
          provider,
          record,
          account,
          outbox
        )
        await provider.users!.setPasswordHash!(userId, passwordHash)
        // A reset closes every way in opened by email, and the challenges
        // of the old password.
        await invalidatePendingTokens(provider, userId)
        if (reset.revokeSessions && !claimed) {
          await sessions.revokeAll(provider, record, userId, 'password_reset')
        }
        await record({ type: 'password.reset', userId })
        await record({ type: 'password.changed', userId, via: 'reset' })
        await revokeTrustedDevices(provider, record, userId, 'password_changed')
        if (account.email !== undefined && settings.messages) {
          await outbox.add({
            type: 'password_changed',
            to: account.email,
            userId,
          })
        }
      })

      if (!reset.autoLogin) {
        return { status: 'password_reset', userId, tokens: undefined }
      }
      const outcome = await flow.complete(
        { userId, clientId: undefined, method: 'magic_link', amr: ['email'] },
        { ...context, meta: context.meta ?? NO_REQUEST }
      )
      return {
        status: 'password_reset',
        userId,
        tokens: outcome.status === 'authenticated' ? outcome.tokens : undefined,
      }
    },
  }
}
