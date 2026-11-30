import { AuthError } from '../core/errors.js'
import type { IssuedTokens, RequestMeta } from '../types.js'
import {
  assertCodeChallenge,
  assertNoSsoEnforcement,
  assertPassword,
  dummyLinkToken,
  issueLinkToken,
  normalizeEmail,
  NO_REQUEST,
  type AccountContext,
  type AccountsKit,
  type ServiceContext,
} from './shared.js'

export interface SignUpInput {
  email: string
  password: string
  /** Fields of `signUp.schema`, validated by the caller. */
  extra?: Record<string, unknown>
  /** Given to the links of the messages, when `redirects.allowed` accepts it. */
  redirectTo?: string
  /**
   * PKCE `codeChallenge` (S256) of the browser that signs up: its
   * `codeVerifier` at `emailVerification.verify()` keeps the password.
   * Without it, the verification link claims the account (the password is
   * removed).
   */
  codeChallenge?: string
  meta?: RequestMeta
  locale?: string
}

/**
 * Outcome of a sign-up. `verification_sent` and `accepted` are the same
 * for a new address and for the address of an existing account: they
 * reveal nothing.
 */
export type SignUpResult =
  | {
      /** A verification link was sent (`emailVerification`). */
      status: 'verification_sent'
    }
  | {
      /** The account exists, or was created without verification nor session. */
      status: 'accepted'
    }
  | {
      /** `signUp.autoLogin`: the account was created, its session started. */
      status: 'authenticated'
      userId: string
      tokens: IssuedTokens
    }

export interface SignUpService {
  /**
   * Creates an account (`users.create()`), sends its verification link,
   * and starts a session with `signUp.autoLogin`. The address of an
   * existing account gets a `sign_up_existing_account` message instead,
   * and the same answer. Throws `WEAK_PASSWORD`, `SIGN_UP_DISABLED` or
   * `SIGN_UP_REJECTED`.
   */
  register(input: SignUpInput, context?: ServiceContext): Promise<SignUpResult>
}

export const createSignUpService = (kit: AccountsKit): SignUpService => ({
  async register(input, options = {}) {
    const { settings, passwords, runWithMessages, flow, link } = kit
    const signUp = settings.signUp!
    if (signUp.mode === 'closed') throw new AuthError('SIGN_UP_DISABLED')
    assertCodeChallenge('signUp.register()', input.codeChallenge)

    const email = normalizeEmail(input.email)
    await assertNoSsoEnforcement(settings, email)
    await assertPassword(passwords, input.password, email)
    const context: AccountContext = {
      ...options,
      meta: input.meta,
      locale: input.locale,
    }
    const verification = settings.emailVerification
    const neutral = verification ? 'verification_sent' : 'accepted'
    const users = settings.dataProvider.users!

    const existing = await users.findByEmail!(email)
    // Both branches hash the password and issue a token: an address is
    // not revealed by the time of the answer.
    const passwordHash = await passwords.hash(input.password)

    if (existing) {
      await runWithMessages(context, async (provider, _record, outbox) => {
        const reset = settings.passwordReset
        const resetUrl = reset
          ? link(
              'password_reset',
              (
                await issueLinkToken(provider.tokens!, {
                  purpose: 'password_reset',
                  userId: existing.userId,
                  identifier: email,
                  ttl: reset.ttl,
                })
              ).token,
              input.redirectTo
            )
          : (await dummyLinkToken(), undefined)
        await outbox.add({
          type: 'sign_up_existing_account',
          to: email,
          userId: existing.userId,
          resetUrl,
        })
      })
      return { status: neutral }
    }

    const userId = await runWithMessages(
      context,
      async (provider, record, outbox) => {
        const created = await provider.users!.create!(
          {
            email,
            passwordHash,
            emailVerified: false,
            method: 'password',
            extra: input.extra ?? {},
          },
          input.meta ?? NO_REQUEST
        )
        await record({
          type: 'user.signed_up',
          userId: created.userId,
          method: 'password',
        })
        if (verification) {
          const { token, expiresAt } = await issueLinkToken(provider.tokens!, {
            purpose: 'email_verification',
            userId: created.userId,
            identifier: email,
            payload: { codeChallenge: input.codeChallenge },
            ttl: verification.ttl,
          })
          await outbox.add({
            type: 'email_verification',
            to: email,
            userId: created.userId,
            url: link('email_verification', token, input.redirectTo),
            token,
            expiresAt,
          })
        } else {
          await dummyLinkToken()
        }
        return created.userId
      }
    )

    if (!signUp.autoLogin) return { status: neutral }
    const outcome = await flow.complete(
      {
        userId,
        clientId: undefined,
        method: 'password',
        amr: ['pwd'],
      },
      { ...context, meta: context.meta ?? NO_REQUEST }
    )
    // A rejection, or a second factor required, leaves the account
    // created: the user logs in.
    if (outcome.status !== 'authenticated') return { status: neutral }
    return { status: 'authenticated', userId, tokens: outcome.tokens }
  },
})
