import { AuthError } from '../core/errors.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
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
   * The link was opened without a proof that the opener chose the
   * password (the `codeVerifier` of the sign-up, or the password): the
   * account was claimed, its password removed. The user sets one with a
   * password reset.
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
   * the same. Anyone may ask it: the link carries no PKCE challenge, and
   * keeps the password of the account only with that password (see
   * `verify()`).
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
   * For an unverified account with a password, the opener of the link
   * proves that they chose it: the `codeVerifier` of the `codeChallenge`
   * given at sign-up (the browser of the sign-up), or the `password` of
   * the account (another device, or the link of a resend). A wrong
   * `password` throws `INVALID_PASSWORD`; a `codeVerifier` that does not
   * match, without `password`, throws `INVALID_CODE_VERIFIER`: the link
   * stays valid, and the password is asked. Without either, the account
   * is claimed by the owner of the address (see
   * `claimUnverifiedAccount()`): its password and its credentials are
   * removed (`passwordRemoved`), and the owner notified
   * (`account_claimed`). Throws `INVALID_TOKEN` for an unknown, expired
   * or used token, or when the address of the account changed.
   */
  verify(
    input: {
      token: string
      codeVerifier?: string
      /** The password of the account, when the verifier is not there. */
      password?: string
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

  /**
   * Whether the opener of a link proves that they chose the password of
   * the account: the verifier of the sign-up, or the password itself.
   * Throws `INVALID_PASSWORD` for a wrong password, and
   * `INVALID_CODE_VERIFIER` for a verifier that does not match: the
   * browser of a sign-up opened a link it cannot prove (a resend), and
   * asks the password.
   */
  const choseThePassword = async (
    codeChallenge: unknown,
    input: { codeVerifier?: string; password?: string },
    passwordHash: string | null
  ) => {
    if (await verifierMatches(codeChallenge, input.codeVerifier)) return true
    if (input.password !== undefined) {
      if (await kit.passwords.verify(input.password, passwordHash)) {
        return true
      }
      throw new AuthError('INVALID_PASSWORD')
    }
    if (input.codeVerifier !== undefined) {
      throw new AuthError('INVALID_CODE_VERIFIER')
    }
    return false
  }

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
                payload: {},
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
          const { userId } = account
          // A password chosen elsewhere than where the link is opened may
          // be someone else's: without a proof that the opener chose it,
          // the owner of the address claims the account.
          const claim =
            !account.emailVerified &&
            account.hasPassword &&
            !(await choseThePassword(
              stored.payload.codeChallenge,
              input,
              account.passwordHash
            ))
          await consumeLinkToken(provider, input.token, 'email_verification')
          if (claim) {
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
