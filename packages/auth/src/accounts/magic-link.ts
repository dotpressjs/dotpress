import { AuthError } from '../core/errors.js'
import type { RequestMeta } from '../types.js'
import { completeLogin, type LoginResult } from './login.js'
import {
  assertCodeChallenge,
  assertCodeVerifier,
  assertNoSsoEnforcement,
  claimUnverifiedAccount,
  consumeLinkToken,
  createAnswerTiming,
  issueLinkToken,
  normalizeEmail,
  NO_REQUEST,
  tokenQuery,
  type AccountsKit,
  type ServiceContext,
} from './shared.js'

export interface MagicLinkService {
  /**
   * Sends a login link to the address of an account, or of any address
   * with `magicLink.signUp` (unless `signUp.mode` is `'closed'`), and
   * invalidates the previous ones of the address. Does nothing for another
   * address, in a comparable time: the caller answers the same.
   *
   * `codeChallenge` (PKCE, S256) binds the link to the device that asks
   * for it: `verify()` then requires its `codeVerifier`. `clientId` is
   * the client of the session, checked by the caller.
   */
  request(
    input: {
      email: string
      redirectTo?: string
      codeChallenge?: string
      clientId?: string
      meta?: RequestMeta
      locale?: string
    },
    context?: ServiceContext
  ): Promise<void>
  /**
   * Starts a session with the token of a link, once, and verifies the
   * address. An unverified account is claimed by the owner of the address
   * (see `claimUnverifiedAccount()`): its password, its credentials, its
   * sessions and its pending links are removed, and the owner notified
   * (`account_claimed`). With `magicLink.signUp`, creates the account of
   * an unknown address (`users.create()`, verified). Throws
   * `INVALID_TOKEN`, `INVALID_CODE_VERIFIER` (the link stays usable),
   * `SIGN_UP_REJECTED`, `SIGN_UP_DISABLED` (`signUp.mode: 'closed'`), or
   * the rejections of the login (account gate, client, `beforeSession`).
   */
  verify(
    input: {
      token: string
      codeVerifier?: string
      meta?: RequestMeta
      locale?: string
      /** Skips the second factor while valid (`mfa.trustedDevices`). */
      trustedDeviceToken?: string
    },
    context?: ServiceContext
  ): Promise<LoginResult>
}

const stringOf = (value: unknown) =>
  typeof value === 'string' ? value : undefined

export const createMagicLinkService = (kit: AccountsKit): MagicLinkService => {
  const timing = createAnswerTiming()
  /** `magicLink.signUp`, unless the sign-up is closed. */
  const signUpOpen =
    kit.settings.magicLink?.signUp === true &&
    kit.settings.signUp?.mode !== 'closed'

  return {
    async request(input, options = {}) {
      const { settings, runWithMessages, link } = kit
      assertCodeChallenge('magicLink.request()', input.codeChallenge)
      const email = normalizeEmail(input.email)
      await assertNoSsoEnforcement(settings, email)
      const account = await settings.dataProvider.users!.findByEmail!(email)
      if (!account && !signUpOpen) {
        await timing.imitate()
        return
      }
      const userId = account?.userId ?? null
      await timing.measure(() =>
        runWithMessages(
          { ...options, meta: input.meta, locale: input.locale },
          async (provider, record, outbox) => {
            const { token, expiresAt } = await issueLinkToken(
              provider.tokens!,
              {
                purpose: 'magic_link',
                userId,
                identifier: email,
                // The links of an address replace each other, with or without
                // account.
                scope: email,
                payload: {
                  codeChallenge: input.codeChallenge,
                  clientId: input.clientId,
                },
                ttl: settings.magicLink!.ttl,
              }
            )
            await record(
              userId === null
                ? { type: 'magic_link.requested' }
                : { type: 'magic_link.requested', userId }
            )
            await outbox.add({
              type: 'magic_link',
              to: email,
              userId,
              url: link('magic_link', token, input.redirectTo),
              token,
              expiresAt,
            })
          }
        )
      )
    },

    async verify(input, options = {}) {
      const { settings, runWithMessages } = kit
      // The notice of a claim does not delay the login, and its failure
      // does not fail it.
      const step = {
        ...options,
        meta: input.meta,
        locale: input.locale,
        background: true,
      }
      const verified = await runWithMessages(
        step,
        async (provider, record, outbox) => {
          const users = provider.users!
          const stored =
            typeof input.token === 'string' && input.token !== ''
              ? await provider.tokens!.find(
                  await tokenQuery(input.token, 'magic_link')
                )
              : undefined
          const email = stored?.identifier
          if (!stored || !email) throw new AuthError('INVALID_TOKEN')
          await assertCodeVerifier(
            stored.payload.codeChallenge,
            input.codeVerifier
          )

          const account = stored.userId
            ? await users.findAccount!(stored.userId)
            : await users.findByEmail!(email)
          // A link of a previous address does not log in with the current one.
          if (
            stored.userId &&
            (!account ||
              account.email === undefined ||
              normalizeEmail(account.email) !== email)
          ) {
            throw new AuthError('INVALID_TOKEN')
          }
          if (!account && !settings.magicLink!.signUp) {
            throw new AuthError('INVALID_TOKEN')
          }
          // A link sent before the sign-up was closed creates no account.
          if (!account && !signUpOpen) throw new AuthError('SIGN_UP_DISABLED')
          await consumeLinkToken(provider, input.token, 'magic_link')

          let userId: string
          if (account) {
            userId = account.userId
            // An unverified account created with a password by someone else:
            // the owner of the address takes it over.
            await claimUnverifiedAccount(kit, provider, record, account, outbox)
          } else {
            const created = await users.create!(
              {
                email,
                passwordHash: null,
                emailVerified: true,
                method: 'magic_link',
                extra: {},
              },
              input.meta ?? NO_REQUEST
            )
            userId = created.userId
            await record({
              type: 'user.signed_up',
              userId,
              method: 'magic_link',
            })
          }
          return { userId, email, clientId: stringOf(stored.payload.clientId) }
        }
      )

      return completeLogin(
        kit,
        {
          userId: verified.userId,
          clientId: verified.clientId,
          method: 'magic_link',
          amr: ['email'],
        },
        {
          identifier: verified.email,
          meta: input.meta,
          trustedDeviceToken: input.trustedDeviceToken,
        }
      )
    },
  }
}
