import { revokeTrustedDevices } from '../mfa/service.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
  assertNoSsoEnforcement,
  assertPassword,
  consumeLinkToken,
  dummyLinkToken,
  findLinkToken,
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
   * previous ones. Does nothing for an unknown address: the caller
   * answers the same.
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
   * Sets a new password with the token of a reset link, revokes every
   * session (`passwordReset.revokeSessions`), and notifies the user.
   * Throws `INVALID_TOKEN` or `WEAK_PASSWORD`; a weak password leaves the
   * token usable.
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
): PasswordResetService => ({
  async request(input, options = {}) {
    const { settings, runWithMessages, link } = kit
    const email = normalizeEmail(input.email)
    await assertNoSsoEnforcement(settings, email)
    const account = await settings.dataProvider.users!.findByEmail!(email)
    if (!account) {
      await dummyLinkToken()
      return
    }
    await runWithMessages(
      { ...options, meta: input.meta, locale: input.locale },
      async (provider, record, outbox) => {
        const { token, expiresAt } = await issueLinkToken(provider.tokens!, {
          purpose: 'password_reset',
          userId: account.userId,
          identifier: email,
          ttl: settings.passwordReset!.ttl,
        })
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
    const { account } = await findLinkToken(
      settings.dataProvider,
      input.token,
      'password_reset'
    )
    await assertPassword(passwords, input.password, account.email)
    const passwordHash = await passwords.hash(input.password)

    const userId = account.userId
    await runWithMessages(context, async (provider, record, outbox) => {
      await consumeLinkToken(provider, input.token, 'password_reset')
      await provider.users!.setPasswordHash!(userId, passwordHash)
      await provider.tokens!.invalidate({
        userId,
        // A reset closes every way in opened by email.
        purposes: ['password_reset', 'magic_link'],
        at: new Date(),
      })
      if (reset.revokeSessions) {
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
})
