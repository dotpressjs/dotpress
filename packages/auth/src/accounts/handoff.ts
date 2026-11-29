import { AuthError } from '../core/errors.js'
import type { AmrValue, AuthMethod, RequestMeta } from '../types.js'
import { completeLogin, type LoginResult } from './login.js'
import {
  assertCodeVerifier,
  consumeLinkToken,
  isCodeChallenge,
  issueLinkToken,
  tokenQuery,
  type AccountsKit,
} from './shared.js'

/** The authentication a handoff code carries to its client. */
export interface HandoffIssueInput {
  userId: string
  method: AuthMethod
  amr: readonly AmrValue[]
  /** Client of the session, already checked by the caller. */
  clientId?: string
  /**
   * Address or username of the login, hashed in the `login.failed`
   * events. Defaults to the user ID.
   */
  identifier?: string
  /** PKCE `codeChallenge` (S256) sent by the client at the start of the flow. */
  codeChallenge?: string
}

export interface HandoffService {
  /**
   * Stores a one-time code for an authentication completed by a redirect
   * flow: the client exchanges it at `POST /auth/token` for a session.
   * Throws `CODE_CHALLENGE_REQUIRED` without a valid `codeChallenge`,
   * with `handoff.pkce: 'required'`.
   */
  issue(input: HandoffIssueInput): Promise<{ code: string; expiresAt: Date }>
  /**
   * Starts the session of a code: once. Throws `INVALID_TOKEN` for an
   * unknown, expired or used code, `INVALID_CODE_VERIFIER` when its PKCE
   * `codeVerifier` is missing or wrong (the code stays usable), or the
   * rejections of the login (account gate, client, `beforeSession`).
   */
  exchange(input: {
    code: string
    codeVerifier?: string
    meta?: RequestMeta
    /** Skips the second factor while valid (`mfa.trustedDevices`). */
    trustedDeviceToken?: string
  }): Promise<LoginResult>
}

const stringOf = (value: unknown) =>
  typeof value === 'string' ? value : undefined

export const createHandoffService = (kit: AccountsKit): HandoffService => ({
  async issue(input) {
    const { settings, run } = kit
    const { codeChallenge } = input
    if (
      codeChallenge === undefined
        ? settings.handoff!.pkce === 'required'
        : !isCodeChallenge(codeChallenge)
    ) {
      throw new AuthError('CODE_CHALLENGE_REQUIRED')
    }
    return run({}, async (provider) => {
      const { token, expiresAt } = await issueLinkToken(provider.tokens!, {
        purpose: 'login_handoff',
        userId: input.userId,
        identifier: null,
        // One scope per code: the parallel logins of a user keep theirs.
        scope: crypto.randomUUID(),
        payload: {
          method: input.method,
          amr: [...input.amr],
          clientId: input.clientId,
          identifier: input.identifier,
          codeChallenge,
        },
        ttl: settings.handoff!.ttl,
      })
      return { code: token, expiresAt }
    })
  },

  async exchange(input) {
    const { run } = kit
    const context = { meta: input.meta }
    const stored = await run(context, async (provider) => {
      const found =
        typeof input.code === 'string' && input.code !== ''
          ? await provider.tokens!.find(
              await tokenQuery(input.code, 'login_handoff')
            )
          : undefined
      if (!found?.userId) throw new AuthError('INVALID_TOKEN')
      await assertCodeVerifier(found.payload.codeChallenge, input.codeVerifier)
      return consumeLinkToken(provider, input.code, 'login_handoff')
    })
    const { payload } = stored
    const userId = stored.userId!
    return completeLogin(
      kit,
      {
        userId,
        clientId: stringOf(payload.clientId),
        method: payload.method as AuthMethod,
        amr: Array.isArray(payload.amr) ? (payload.amr as AmrValue[]) : [],
      },
      {
        identifier: stringOf(payload.identifier) ?? userId,
        meta: input.meta,
        trustedDeviceToken: input.trustedDeviceToken,
      }
    )
  },
})
