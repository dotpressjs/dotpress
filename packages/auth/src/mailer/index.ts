import {
  defineTemplate,
  type Mailer,
  type MailTemplate,
} from '@dotpress/mailer'
import { z } from 'zod'
import type {
  AuthMessage,
  AuthMessageType,
  MessageContext,
  MessagesOptions,
} from '../accounts/types.js'

const link = z.object({ url: z.string(), expiresAt: z.string() })

/** Data of the template of each message type. */
export interface AuthMailData {
  email_verification: { url: string; expiresAt: string }
  sign_up_existing_account: { resetUrl?: string | undefined }
  password_reset: { url: string; expiresAt: string }
  password_changed: Record<string, never>
  email_change: { url: string; expiresAt: string }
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

/** The templates of `createMailerMessages()`, in English. */
export const DEFAULT_AUTH_MAIL_TEMPLATES: AuthMailTemplates = {
  email_verification: defineTemplate({
    name: 'auth.email_verification',
    schema: link,
    subject: 'Verify your email address',
    html: paragraphs(
      'Confirm that this address is yours to activate your account.',
      button('Verify my email address'),
      'This link expires on {{expiresAt}}. If you did not sign up, ignore this email.'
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

export interface MailerMessagesOptions {
  /**
   * Templates replacing the default ones, by message type: translated
   * templates, or the layout of the app. Each receives the data of
   * `AuthMailData`.
   */
  templates?: Partial<AuthMailTemplates>
  /**
   * Delivers the codes of the SMS factors (`mfa.sms`): the mailer sends
   * the email messages only.
   */
  sms?: (
    message: Extract<AuthMessage, { type: 'mfa_code' }>,
    context: MessageContext
  ) => Promise<void>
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

/**
 * Delivers the messages of `@dotpress/auth` by email, with a mailer of
 * `@dotpress/mailer`: `messages: createMailerMessages(mailer)`. Each
 * message is rendered with its template, in the locale of the request.
 *
 * @example
 * const auth = createAuth({
 *   // …
 *   messages: createMailerMessages(mailer, {
 *     templates: { password_reset: myResetTemplate },
 *   }),
 * })
 */
export const createMailerMessages = (
  mailer: Mailer,
  options: MailerMessagesOptions = {}
): MessagesOptions => {
  if (typeof mailer?.send !== 'function') {
    throw new TypeError(
      'createMailerMessages(): expected a mailer of @dotpress/mailer.'
    )
  }
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('createMailerMessages(): options must be an object.')
  }
  for (const key of Object.keys(options)) {
    if (key !== 'templates' && key !== 'sms') {
      throw new TypeError(`createMailerMessages(): unknown option "${key}".`)
    }
  }
  const templates: AuthMailTemplates = {
    ...DEFAULT_AUTH_MAIL_TEMPLATES,
    ...options.templates,
  }
  for (const type of Object.keys(options.templates ?? {})) {
    if (!(type in DEFAULT_AUTH_MAIL_TEMPLATES)) {
      throw new TypeError(
        `createMailerMessages(): unknown message type "templates.${type}".`
      )
    }
  }

  return {
    async send(message, context) {
      if (message.type === 'mfa_code' && message.channel === 'sms') {
        if (!options.sms) {
          throw new Error(
            'createMailerMessages(): an SMS code needs the sms option.'
          )
        }
        await options.sms(message, context)
        return
      }
      const { locale } = context
      const template = templates[message.type] as MailTemplate<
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
