import { AuthError } from '../core/errors.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
  assertCodeChallenge,
  assertCodeVerifier,
  claimUnverifiedAccount,
  consumeLinkToken,
  createAnswerTiming,
  findLinkToken,
  isCodeChallenge,
  issueLinkToken,
  normalizeEmail,
  NO_REQUEST,
  type ServiceContext,
  type AccountsKit,
} from './shared.js'

export interface EmailVerificationResult {
  status: 'verified'
  userId: string
  /**
   * The link was opened without the `codeVerifier` of the sign-up (or of
   * the resend): the account was claimed, its password removed. The user
   * sets one with a password reset.
   */
  passwordRemoved: boolean
  /** With `emailVerification.autoLogin`: the session started. */
  tokens: IssuedTokens | undefined
}

/** Whether a `codeVerifier` matches the `codeChallenge` of a link. */
const verifierMatches = async (
  codeChallenge: unknown,
  codeVerifier: string | undefined
) => {
  if (!isCodeChallenge(codeChallenge) || codeVerifier === undefined) {
    return false
  }
  try {
    await assertCodeVerifier(codeChallenge, codeVerifier)
    return true
  } catch (error) {
    if (error instanceof AuthError) return false
    throw error
  }
}

export interface EmailVerificationService {
  /**
   * Sends a new verification link to the address of an unverified
   * account, and invalidates the previous ones. Does nothing for an
   * unknown or verified address, in a comparable time: the caller answers
   * the same. `codeChallenge` (PKCE, S256) binds the link to the browser
   * that asks for it, like at sign-up.
   */
  resend(
    input: {
      email: string
      redirectTo?: string
      codeChallenge?: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Verifies an address with the token of its link
   * (`users.markEmailVerified()`), and revokes the sessions opened before
   * (`email_verified`): someone else may have signed up with the address.
   * The `codeVerifier` of the `codeChallenge` given at sign-up (or resend)
   * proves that the browser that chose the password opened the link.
   * Without it (missing, wrong, or a link without challenge), an
   * unverified account with a password is claimed by the owner of the
   * address (see `claimUnverifiedAccount()`): its password and its
   * credentials are removed (`passwordRemoved`), and the owner notified
   * (`account_claimed`). Throws `INVALID_TOKEN` for an unknown, expired
   * or used token, or when the address of the account changed.
   */
  verify(
    input: {
      token: string
      codeVerifier?: string
      meta?: RequestMeta
      locale?: string
    },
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
      assertCodeChallenge('emailVerification.resend()', input.codeChallenge)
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
                payload: { codeChallenge: input.codeChallenge },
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
      const { settings, runWithMessages, flow, sessions } = kit
      // The notice of a claim does not delay the answer, and its failure
      // does not fail a verification already committed.
      const context = {
        ...options,
        meta: input.meta,
        locale: input.locale,
        background: true,
      }
      const verified = await runWithMessages(
        context,
        async (provider, record, outbox) => {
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
          const { userId } = account
          // A password chosen in another browser than the one that opens
          // the link may be someone else's: the owner of the address
          // claims the account.
          if (
            !account.emailVerified &&
            account.hasPassword &&
            !(await verifierMatches(
              stored.payload.codeChallenge,
              input.codeVerifier
            ))
          ) {
            await claimUnverifiedAccount(kit, provider, record, account, outbox)
            return { userId, passwordRemoved: true }
          }
          if (!account.emailVerified) {
            // The sessions opened before the proof are not the owner's.
            await sessions.revokeAll(provider, record, userId, 'email_verified')
          }
          await provider.users!.markEmailVerified!(userId, new Date())
          await record({ type: 'user.email_verified', userId })
          return { userId, passwordRemoved: false }
        }
      )

      if (!settings.emailVerification!.autoLogin) {
        return { status: 'verified', ...verified, tokens: undefined }
      }
      const outcome = await flow.complete(
        {
          userId: verified.userId,
          clientId: undefined,
          method: 'magic_link',
          amr: ['email'],
        },
        { ...context, meta: context.meta ?? NO_REQUEST }
      )
      return {
        status: 'verified',
        ...verified,
        tokens: outcome.status === 'authenticated' ? outcome.tokens : undefined,
      }
    },
  }
}
