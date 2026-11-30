import {
  defineTemplate,
  type Mailer,
  type MailTemplate,
} from '@dotpress/mailer'
import { z } from 'zod'
import type {
  AuthMessage,
  AuthMessageType,
  MessagesOptions,
} from '../accounts/types.js'

const link = z.object({ url: z.string(), expiresAt: z.string() })

/** Data of the template of each message type. */
export interface AuthMailData {
  email_verification: { url: string; expiresAt: string }
  sign_up_existing_account: { resetUrl?: string | undefined }
  password_reset: { url: string; expiresAt: string }
  password_changed: Record<string, never>
  account_claimed: { passwordRemoved: boolean }
  email_change: { url: string; expiresAt: string }
  email_change_requested: { newEmail: string }
  email_changed: { newEmail: string }
  magic_link: { url: string; expiresAt: string }
  mfa_code: {
    code: string
    purpose: 'login' | 'step_up' | 'enrollment'
    expiresAt: string
  }
}

/** A template for each message type, with its data. */
export type AuthMailTemplates = {
  [Type in AuthMessageType]: MailTemplate<AuthMailData[Type]>
}

const paragraphs = (...lines: string[]) =>
  lines.map((line) => `<p>${line}</p>`).join('\n')

const button = (label: string) =>
  `<p><a href="{{url}}">${label}</a></p>\n<p>Or copy this link: {{url}}</p>`

/** The email templates of `createAuthMessages()`, in English. */
export const DEFAULT_AUTH_MAIL_TEMPLATES: AuthMailTemplates = {
  email_verification: defineTemplate({
    name: 'auth.email_verification',
    schema: link,
    subject: 'Verify your email address',
    html: paragraphs(
      'Confirm that this address is yours to activate your account.',
      button('Verify my email address'),
      'This link expires on {{expiresAt}}. If you did not sign up, do not click it and ignore this email: someone else used your address.'
    ),
  }),
  sign_up_existing_account: defineTemplate({
    name: 'auth.sign_up_existing_account',
    schema: z.object({ resetUrl: z.string().optional() }),
    subject: 'You already have an account',
    html: paragraphs(
      'Someone tried to sign up with this address, which already has an account.',
      '{{#resetUrl}}Forgot your password? <a href="{{resetUrl}}">Reset it</a>.{{/resetUrl}}',
      'If it was not you, ignore this email: nothing changed.'
    ),
  }),
  password_reset: defineTemplate({
    name: 'auth.password_reset',
    schema: link,
    subject: 'Reset your password',
    html: paragraphs(
      'Choose a new password for your account.',
      button('Reset my password'),
      'This link expires on {{expiresAt}}. If you did not ask for it, ignore this email: your password does not change.'
    ),
  }),
  password_changed: defineTemplate({
    name: 'auth.password_changed',
    schema: z.object({}),
    subject: 'Your password was changed',
    html: paragraphs(
      'The password of your account was changed, and your other sessions were closed.',
      'If it was not you, reset your password now and contact us.'
    ),
  }),
  account_claimed: defineTemplate({
    name: 'auth.account_claimed',
    schema: z.object({ passwordRemoved: z.boolean() }),
    subject: 'Your email address is confirmed',
    html: paragraphs(
      'Your email address is confirmed. Someone may have used it before you did: what was set on the account before the confirmation was removed (password, passkeys, linked accounts, second factors), and its other sessions were closed.',
      '{{#passwordRemoved}}To log in with a password, choose one with "Forgot your password?".{{/passwordRemoved}}',
      'If you did not create this account, contact us.'
    ),
  }),
  email_change: defineTemplate({
    name: 'auth.email_change',
    schema: link,
    subject: 'Confirm your new email address',
    html: paragraphs(
      'Confirm that this address is yours to make it the address of your account.',
      button('Confirm my new address'),
      'This link expires on {{expiresAt}}. If you did not ask for it, ignore this email.'
    ),
  }),
  email_change_requested: defineTemplate({
    name: 'auth.email_change_requested',
    schema: z.object({ newEmail: z.string() }),
    subject: 'A change of your email address was requested',
    html: paragraphs(
      'Someone asked to change the address of your account to {{newEmail}}. The change is made once the new address is confirmed.',
      'If it was not you, reset your password now and contact us.'
    ),
  }),
  email_changed: defineTemplate({
    name: 'auth.email_changed',
    schema: z.object({ newEmail: z.string() }),
    subject: 'Your email address was changed',
    html: paragraphs(
      'The address of your account is now {{newEmail}}.',
      'If it was not you, contact us now.'
    ),
  }),
  magic_link: defineTemplate({
    name: 'auth.magic_link',
    schema: link,
    subject: 'Your login link',
    html: paragraphs(
      'Use this link to log in.',
      button('Log in'),
      'This link expires on {{expiresAt}} and works once. If you did not ask for it, ignore this email.'
    ),
  }),
  mfa_code: defineTemplate({
    name: 'auth.mfa_code',
    schema: z.object({
      code: z.string(),
      purpose: z.enum(['login', 'step_up', 'enrollment']),
      expiresAt: z.string(),
    }),
    subject: 'Your verification code',
    html: paragraphs(
      'Your verification code is:',
      '<strong style="font-size: 24px; letter-spacing: 4px">{{code}}</strong>',
      'It expires on {{expiresAt}}. If you did not ask for it, change your password: someone knows it.'
    ),
  }),
}

/** An SMS of the auth: a phone number (E.164) and a short text. */
export interface SmsMessage {
  to: string
  text: string
}

/** Sends the SMS: the client of an SMS provider (Twilio, Telnyx…). */
export interface SmsSender {
  send(message: SmsMessage): Promise<unknown>
}

/** Data of the SMS template of each message type. */
export interface AuthSmsData {
  mfa_code: {
    code: string
    purpose: 'login' | 'step_up' | 'enrollment'
    expiresAt: Date
  }
}

/** The text of an SMS, in the locale of the request. */
export type SmsTemplate<Data> = (
  data: Data,
  context: { locale: string | undefined }
) => string

/** An SMS template for each message type sent by SMS. */
export type AuthSmsTemplates = {
  [Type in keyof AuthSmsData]: SmsTemplate<AuthSmsData[Type]>
}

const SMS_PURPOSES = {
  login: 'your login code',
  step_up: 'your code to confirm this action',
  enrollment: 'your code to confirm this phone number',
} as const

/** The SMS templates of `createAuthMessages()`, in English. */
export const DEFAULT_AUTH_SMS_TEMPLATES: AuthSmsTemplates = {
  mfa_code: ({ code, purpose }) =>
    `${code} is ${SMS_PURPOSES[purpose]}. Do not share it.`,
}

/** Data of the template of a message. */
const dataOf = (message: AuthMessage): AuthMailData[AuthMessageType] => {
  switch (message.type) {
    case 'email_verification':
    case 'password_reset':
    case 'email_change':
    case 'magic_link':
      return { url: message.url, expiresAt: message.expiresAt.toISOString() }
    case 'sign_up_existing_account':
      return message.resetUrl === undefined
        ? {}
        : { resetUrl: message.resetUrl }
    case 'password_changed':
      return {}
    case 'account_claimed':
      return { passwordRemoved: message.passwordRemoved }
    case 'email_change_requested':
    case 'email_changed':
      return { newEmail: message.newEmail }
    case 'mfa_code':
      return {
        code: message.code,
        purpose: message.purpose,
        expiresAt: message.expiresAt.toISOString(),
      }
  }
}

/** Templates of `createAuthMessages()`, by channel: each replaces a default. */
export interface AuthMessageTemplates {
  email?: Partial<AuthMailTemplates>
  sms?: Partial<AuthSmsTemplates>
}

export interface AuthMessagesOptions {
  /** Sends the emails: a mailer of `@dotpress/mailer`. */
  mailer: Mailer
  /** Sends the SMS codes of `mfa.sms`. Required by `mfa.sms`. */
  sms?: SmsSender
  /**
   * Templates replacing the default ones, by channel and message type:
   * translated templates, or the layout of the app.
   */
  templates?: AuthMessageTemplates
  /** `timing` of `messages`. Defaults to `'after_commit'`. */
  timing?: MessagesOptions['timing']
}

const OPTIONS = ['mailer', 'sms', 'templates', 'timing']

const assertTemplates = (
  channel: keyof AuthMessageTemplates,
  templates: object | undefined,
  defaults: object
) => {
  for (const type of Object.keys(templates ?? {})) {
    if (!(type in defaults)) {
      throw new TypeError(
        `createAuthMessages(): unknown message type "templates.${channel}.${type}".`
      )
    }
  }
}

/**
 * Delivers the messages of `@dotpress/auth`: the emails with a mailer of
 * `@dotpress/mailer`, the SMS codes with an `SmsSender`. Each message
 * type has a minimal template, in English, that the app replaces with its
 * own (`templates.email`, `templates.sms`). Rendered in the locale of the
 * request.
 *
 * @example
 * const auth = createAuth({
 *   // …
 *   messages: createAuthMessages({
 *     mailer,
 *     sms, // with mfa.sms
 *     templates: { email: { password_reset: myResetTemplate } },
 *   }),
 * })
 */
export const createAuthMessages = (
  options: AuthMessagesOptions
): MessagesOptions => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('createAuthMessages(): options must be an object.')
  }
  for (const key of Object.keys(options)) {
    if (!OPTIONS.includes(key)) {
      throw new TypeError(`createAuthMessages(): unknown option "${key}".`)
    }
  }
  const { mailer, sms, templates = {} } = options
  if (typeof mailer?.send !== 'function') {
    throw new TypeError(
      'createAuthMessages(): mailer must be a mailer of @dotpress/mailer.'
    )
  }
  if (sms !== undefined && typeof sms?.send !== 'function') {
    throw new TypeError(
      'createAuthMessages(): sms must have a send({ to, text }) method.'
    )
  }
  for (const key of Object.keys(templates)) {
    if (key !== 'email' && key !== 'sms') {
      throw new TypeError(
        `createAuthMessages(): unknown channel "templates.${key}".`
      )
    }
  }
  assertTemplates('email', templates.email, DEFAULT_AUTH_MAIL_TEMPLATES)
  assertTemplates('sms', templates.sms, DEFAULT_AUTH_SMS_TEMPLATES)
  const mails: AuthMailTemplates = {
    ...DEFAULT_AUTH_MAIL_TEMPLATES,
    ...templates.email,
  }
  const texts: AuthSmsTemplates = {
    ...DEFAULT_AUTH_SMS_TEMPLATES,
    ...templates.sms,
  }

  return {
    channels: sms ? ['email', 'sms'] : ['email'],
    ...(options.timing !== undefined && { timing: options.timing }),
    async send(message, { locale }) {
      if (message.type === 'mfa_code' && message.channel === 'sms') {
        if (!sms) {
          throw new Error(
            'createAuthMessages(): an SMS code needs the sms option.'
          )
        }
        await sms.send({
          to: message.to,
          text: texts.mfa_code(
            {
              code: message.code,
              purpose: message.purpose,
              expiresAt: message.expiresAt,
            },
            { locale }
          ),
        })
        return
      }
      const template = mails[message.type] as MailTemplate<
        AuthMailData[AuthMessageType]
      >
      await mailer.send(template, {
        to: message.to,
        locale,
        data: dataOf(message),
      })
    },
  }
}
