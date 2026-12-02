import type { Duration } from '@dotpress/core'
import type * as z from 'zod'
import type { AuthMethod, DataProvider, RequestMeta } from '../types.js'

/** Input of `users.create()`: a new account. */
export interface NewUser {
  /** Normalized by Dotpress: trimmed, lowercase. */
  email: string
  passwordHash: string | null
  emailVerified: boolean
  method: AuthMethod
  /** Fields of the `signUp.schema` setting, validated. */
  extra: Record<string, unknown>
}

/** Purpose of a verification token: what it proves. */
export type VerificationPurpose =
  | 'email_verification'
  | 'password_reset'
  | 'email_change'
  | 'magic_link'
  | 'login_handoff'
  | 'mfa_challenge'
  | 'mfa_enrollment'
  | 'passkey_challenge'

/** A verification token to store: only its hash is given. */
export interface NewVerificationToken {
  purpose: VerificationPurpose
  /** SHA-256 of the token, hexadecimal. */
  tokenHash: string
  userId: string | null
  /** Address the token was sent to: the new address of an email change. */
  identifier: string | null
  /** Subdivision of a purpose; `null` for the links. */
  scope: string | null
  /** Data of the flow, never a secret. */
  payload: Record<string, unknown>
  expiresAt: Date
  maxAttempts: number
}

export interface StoredVerificationToken extends NewVerificationToken {
  id: string
  attempts: number
  createdAt: Date
}

/** Lookup of a valid token: neither consumed nor expired, attempts left. */
export interface VerificationTokenQuery {
  tokenHash: string
  purpose: VerificationPurpose
  at: Date
}

/**
 * Optional store of the single-use tokens sent by email (`dataProvider.
 * tokens`): verification, password reset and email change links.
 */
export interface VerificationTokenStore {
  /**
   * Stores a token, and invalidates the active ones of the same purpose,
   * user and scope. Atomic.
   */
  create(token: NewVerificationToken): Promise<{ id: string }>
  /** Reads a valid token without consuming it. */
  find(
    query: VerificationTokenQuery
  ): Promise<StoredVerificationToken | undefined>
  /**
   * Consumes a valid token and returns it; `undefined` when it is unknown,
   * expired, already consumed or out of attempts. Atomic: of two parallel
   * consumptions, one wins.
   */
  consume(
    query: VerificationTokenQuery
  ): Promise<StoredVerificationToken | undefined>
  /** Invalidates the active tokens of a user for some purposes. */
  invalidate(input: {
    userId: string
    purposes: readonly VerificationPurpose[]
    at: Date
  }): Promise<void>
  /**
   * Counts a wrong code against a token, and returns the attempts. Atomic.
   * Needed by `mfa`.
   */
  recordFailedAttempt?(id: string): Promise<number>
  /** Replaces the payload of a valid token (a new code). Needed by `mfa`. */
  update?(id: string, payload: Record<string, unknown>): Promise<void>
}

/**
 * A message to deliver to a user: Dotpress never sends anything itself.
 * `url` is the link of the app page that posts `token` to the API.
 */
export type AuthMessage =
  | {
      type: 'email_verification'
      to: string
      userId: string
      url: string
      token: string
      expiresAt: Date
    }
  | {
      /** A sign-up with the address of an existing account. */
      type: 'sign_up_existing_account'
      to: string
      userId: string
      /** Link to reset the password, with `passwordReset`. */
      resetUrl: string | undefined
    }
  | {
      type: 'password_reset'
      to: string
      userId: string
      url: string
      token: string
      expiresAt: Date
    }
  | { type: 'password_changed'; to: string; userId: string }
  | {
      /**
       * The owner of the address claimed an unverified account (magic
       * link, unbound verification link, password reset, provider): the
       * password and the credentials set before the proof were removed.
       * `passwordRemoved`: a password login needs a new password (reset).
       */
      type: 'account_claimed'
      to: string
      userId: string
      passwordRemoved: boolean
    }
  | {
      /** Sent to the new address, to confirm it. */
      type: 'email_change'
      to: string
      userId: string
      url: string
      token: string
      expiresAt: Date
    }
  | {
      /**
       * Sent to the current address when a change is requested
       * (`emailChange.notifyOldAddress`): the owner of the mailbox learns
       * it before the change is confirmed.
       */
      type: 'email_change_requested'
      to: string
      userId: string
      newEmail: string
    }
  | {
      /** Sent to the old address once the change is confirmed. */
      type: 'email_changed'
      to: string
      userId: string
      newEmail: string
    }
  | {
      /**
       * A login link. `userId` is `null` for an address without account,
       * with `magicLink.signUp`: the account is created when it is used.
       */
      type: 'magic_link'
      to: string
      userId: string | null
      url: string
      token: string
      expiresAt: Date
    }
  | {
      /** A one-time code of a second factor, by email or SMS. */
      type: 'mfa_code'
      channel: MessageChannel
      /** An email address, or a phone number (E.164). */
      to: string
      userId: string
      code: string
      /** Login, step-up, or confirmation of a new factor. */
      purpose: 'login' | 'step_up' | 'enrollment'
      expiresAt: Date
    }

export type AuthMessageType = AuthMessage['type']

/** Context of a message delivery. */
export interface MessageContext {
  /**
   * The data provider of the step: bound to its transaction with
   * `timing: 'in_transaction'` (outbox pattern).
   */
  provider: DataProvider
  /** First language of the `Accept-Language` header of the request. */
  locale: string | undefined
  /** The request; missing for service calls without `meta`. */
  meta: RequestMeta | undefined
}

export interface MessagesOptions {
  /** Delivers a message: an email, an outbox row, a queue job… */
  send(message: AuthMessage, context: MessageContext): Promise<void>
  /**
   * `'after_commit'` (default): called after the step, its errors logged.
   * `'in_transaction'`: called inside the transaction of the step, with the
   * transactional provider; an error fails the step (outbox pattern).
   */
  timing?: 'after_commit' | 'in_transaction'
  /**
   * Channels `send` delivers. Defaults to every channel. `createAuth()`
   * refuses `mfa.sms` without `sms`.
   */
  channels?: readonly MessageChannel[]
}

/** How a message reaches the user. */
export type MessageChannel = 'email' | 'sms'

/** Links of the messages, by type. */
export type LinkType =
  'email_verification' | 'password_reset' | 'email_change' | 'magic_link'

export interface LinksOptions {
  /** URL of the app the links open, like `https://app.example.com`. */
  baseUrl?: string
  /**
   * Paths of the app pages, from `baseUrl`. Defaults to `/verify-email`,
   * `/reset-password`, `/confirm-email-change` and `/magic-link`.
   */
  paths?: Partial<Record<LinkType, string>>
  /** Builds the links instead of `baseUrl` and `paths`. */
  build?: (input: {
    type: LinkType
    token: string
    redirectTo: string | undefined
  }) => string
}

export interface RedirectsOptions {
  /**
   * URLs accepted for `redirectTo`: an origin (`https://app.example.com`),
   * or an origin and a path prefix (`https://app.example.com/account`).
   * Other values are ignored (open redirect protection).
   */
  allowed: readonly string[]
}

export interface SignUpOptions {
  /**
   * `'open'` (default), `'invite_only'` (`users.create()` validates the
   * invitation, a field of `schema`), or `'closed'` (`403
   * SIGN_UP_DISABLED`).
   */
  mode?: 'open' | 'invite_only' | 'closed'
  /** Fields of the sign-up besides `email` and `password`, given to `users.create()`. */
  schema?: (zod: typeof z) => Record<string, z.ZodType>
  /**
   * Starts a session at sign-up. Defaults to `true` without
   * `emailVerification`, `false` with it, and is not allowed with
   * `emailVerification.required`. The answer of a new address
   * (`authenticated`) then differs from the one of an existing account
   * (`accepted`): it reveals which addresses have an account.
   */
  autoLogin?: boolean
}

export interface EmailVerificationOptions {
  /**
   * Rejects password logins of unverified accounts (`403
   * EMAIL_NOT_VERIFIED`). Defaults to `false`.
   */
  required?: boolean
  /** Lifetime of the links. Defaults to 24 hours. */
  ttl?: Duration
  /** Starts a session when the email is verified. Defaults to `false`. */
  autoLogin?: boolean
}

export interface PasswordResetOptions {
  /** Lifetime of the links. Defaults to 1 hour. */
  ttl?: Duration
  /** Revokes every session of the user. Defaults to `true`. */
  revokeSessions?: boolean
  /** Starts a session after the reset. Defaults to `false`. */
  autoLogin?: boolean
}

export interface EmailChangeOptions {
  /** Lifetime of the links. Defaults to 1 hour. */
  ttl?: Duration
  /**
   * Notifies the current address when a change is requested
   * (`email_change_requested`), and once it is confirmed
   * (`email_changed`). Defaults to `true`.
   */
  notifyOldAddress?: boolean
  /** Revokes every session of the user. Defaults to `true`. */
  revokeSessions?: boolean
}

export interface ResolvedSignUpOptions {
  mode: 'open' | 'invite_only' | 'closed'
  schema: SignUpOptions['schema']
  autoLogin: boolean
}

export interface ResolvedEmailVerificationOptions {
  required: boolean
  /** In seconds. */
  ttl: number
  autoLogin: boolean
}

export interface ResolvedPasswordResetOptions {
  ttl: number
  revokeSessions: boolean
  autoLogin: boolean
}

export interface ResolvedEmailChangeOptions {
  ttl: number
  notifyOldAddress: boolean
  revokeSessions: boolean
}

export interface MagicLinkOptions {
  /** Lifetime of the links. Defaults to 15 minutes. */
  ttl?: Duration
  /**
   * Sends a link to unknown addresses too: the account is created
   * (`users.create()`, verified) when the link is used. Defaults to
   * `false`. No account is created while `signUp.mode` is `'closed'`.
   */
  signUp?: boolean
}

export interface ResolvedMagicLinkOptions {
  ttl: number
  signUp: boolean
}

export interface HandoffOptions {
  /** Lifetime of the codes. Defaults to 60 seconds. */
  ttl?: Duration
  /**
   * `'required'` (default): every code is bound to a PKCE
   * `codeChallenge` (S256), its `codeVerifier` is required at exchange.
   * `'optional'`: codes without challenge are accepted.
   */
  pkce?: 'required' | 'optional'
}

export interface ResolvedHandoffOptions {
  ttl: number
  pkce: 'required' | 'optional'
}

export interface ResolvedMessagesOptions {
  send: MessagesOptions['send']
  timing: 'after_commit' | 'in_transaction'
  channels: readonly MessageChannel[]
}
