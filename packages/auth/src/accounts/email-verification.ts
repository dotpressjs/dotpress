import { AuthError } from '../core/errors.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
  consumeLinkToken,
  createAnswerTiming,
  findLinkToken,
  issueLinkToken,
  normalizeEmail,
  NO_REQUEST,
  type ServiceContext,
  type AccountsKit,
} from './shared.js'

export interface EmailVerificationResult {
  status: 'verified'
  userId: string
  /** With `emailVerification.autoLogin`: the session started. */
  tokens: IssuedTokens | undefined
}

export interface EmailVerificationService {
  /**
   * Sends a new verification link to the address of an unverified
   * account, and invalidates the previous ones. Does nothing for an
   * unknown or verified address, in a comparable time: the caller answers
   * the same.
   */
  resend(
    input: {
      email: string
      redirectTo?: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Verifies an address with the token of its link
   * (`users.markEmailVerified()`), and revokes the sessions opened before
   * (`email_verified`): someone else may have signed up with the address.
   * Throws `INVALID_TOKEN` for an unknown, expired or used token, or when
   * the address of the account changed.
   */
  verify(
    input: { token: string; meta?: RequestMeta },
    context?: ServiceContext
  ): Promise<EmailVerificationResult>
}

export const createEmailVerificationService = (
  kit: AccountsKit
): EmailVerificationService => {
  const timing = createAnswerTiming()

  return {
    async resend(input, options = {}) {
      const { settings, runWithMessages, link } = kit
      const email = normalizeEmail(input.email)
      const account = await settings.dataProvider.users!.findByEmail!(email)
      if (!account || account.emailVerified) {
        await timing.imitate()
        return
      }
      await timing.measure(() =>
        runWithMessages(
          { ...options, meta: input.meta, locale: input.locale },
          async (provider, _record, outbox) => {
            const { token, expiresAt } = await issueLinkToken(
              provider.tokens!,
              {
                purpose: 'email_verification',
                userId: account.userId,
                identifier: email,
                ttl: settings.emailVerification!.ttl,
              }
            )
            await outbox.add({
              type: 'email_verification',
              to: email,
              userId: account.userId,
              url: link('email_verification', token, input.redirectTo),
              token,
              expiresAt,
            })
          }
        )
      )
    },

    async verify(input, options = {}) {
      const { settings, run, flow, sessions } = kit
      const context = { ...options, meta: input.meta }
      const userId = await run(context, async (provider, record) => {
        const { stored, account } = await findLinkToken(
          provider,
          input.token,
          'email_verification'
        )
        // A link of a previous address does not verify the current one.
        if (
          account.email === undefined ||
          normalizeEmail(account.email) !== stored.identifier
        ) {
          throw new AuthError('INVALID_TOKEN')
        }
        await consumeLinkToken(provider, input.token, 'email_verification')
        if (!account.emailVerified) {
          // The sessions opened before the proof are not the owner's.
          await sessions.revokeAll(
            provider,
            record,
            account.userId,
            'email_verified'
          )
        }
        await provider.users!.markEmailVerified!(account.userId, new Date())
        await record({ type: 'user.email_verified', userId: account.userId })
        return account.userId
      })

      if (!settings.emailVerification!.autoLogin) {
        return { status: 'verified', userId, tokens: undefined }
      }
      const outcome = await flow.complete(
        { userId, clientId: undefined, method: 'magic_link', amr: ['email'] },
        { ...context, meta: context.meta ?? NO_REQUEST }
      )
      return {
        status: 'verified',
        userId,
        tokens: outcome.status === 'authenticated' ? outcome.tokens : undefined,
      }
    },
  }
}
