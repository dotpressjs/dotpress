import {
  createMailer,
  createMemoryProvider,
  defineTemplate,
} from '@dotpress/mailer'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AuthMessage, DataProvider } from '../src/index.js'
import { createAuthMessages } from '../src/messages/index.js'

const setup = () => {
  const outbox = createMemoryProvider()
  const mailer = createMailer({
    provider: outbox,
    from: 'Acme <noreply@acme.test>',
  })
  return { outbox, mailer }
}

const context = {
  provider: {} as DataProvider,
  locale: undefined,
  meta: undefined,
}

const expiresAt = new Date('2026-01-01T10:00:00.000Z')

const MESSAGES: AuthMessage[] = [
  {
    type: 'email_verification',
    to: 'ada@example.com',
    userId: 'u1',
    url: 'https://app.test/verify-email?token=abc',
    token: 'abc',
    expiresAt,
  },
  {
    type: 'sign_up_existing_account',
    to: 'ada@example.com',
    userId: 'u1',
    resetUrl: 'https://app.test/reset-password?token=def',
  },
  {
    type: 'password_reset',
    to: 'ada@example.com',
    userId: 'u1',
    url: 'https://app.test/reset-password?token=ghi',
    token: 'ghi',
    expiresAt,
  },
  { type: 'password_changed', to: 'ada@example.com', userId: 'u1' },
  {
    type: 'account_claimed',
    to: 'ada@example.com',
    userId: 'u1',
    passwordRemoved: true,
  },
  {
    type: 'email_change',
    to: 'ada@lovelace.dev',
    userId: 'u1',
    url: 'https://app.test/confirm-email-change?token=jkl',
    token: 'jkl',
    expiresAt,
  },
  {
    type: 'email_change_requested',
    to: 'ada@example.com',
    userId: 'u1',
    newEmail: 'ada@lovelace.dev',
  },
  {
    type: 'email_changed',
    to: 'ada@example.com',
    userId: 'u1',
    newEmail: 'ada@lovelace.dev',
  },
  {
    type: 'magic_link',
    to: 'grace@example.com',
    userId: null,
    url: 'https://app.test/magic-link?token=mno',
    token: 'mno',
    expiresAt,
  },
  {
    type: 'mfa_code',
    channel: 'email',
    to: 'ada@example.com',
    userId: 'u1',
    code: '482913',
    purpose: 'login',
    expiresAt,
  },
]

const SMS_CODE: AuthMessage = {
  type: 'mfa_code',
  channel: 'sms',
  to: '+33612345678',
  userId: 'u1',
  code: '123456',
  purpose: 'login',
  expiresAt,
}

describe('createAuthMessages()', () => {
  it.each(MESSAGES)(
    'sends $type with its default template',
    async (message) => {
      const { outbox, mailer } = setup()

      await createAuthMessages({ mailer }).send(message, context)

      const sent = outbox.last()!
      expect(sent.to).toEqual([{ address: message.to }])
      expect(sent.subject).not.toBe('')
      for (const value of [
        'url' in message && message.url,
        'resetUrl' in message && message.resetUrl,
        'newEmail' in message && message.newEmail,
        'code' in message && message.code,
      ]) {
        if (value) expect(sent.html).toContain(value.replaceAll('&', '&amp;'))
      }
    }
  )

  it('tells the owner of a claimed account to choose a password when it was removed', async () => {
    const { outbox, mailer } = setup()
    const messages = createAuthMessages({ mailer })
    const claimed = {
      type: 'account_claimed',
      to: 'ada@example.com',
      userId: 'u1',
    } as const

    await messages.send({ ...claimed, passwordRemoved: true }, context)
    expect(outbox.last()!.html).toContain('Forgot your password?')
    await messages.send({ ...claimed, passwordRemoved: false }, context)
    expect(outbox.last()!.html).not.toContain('Forgot your password?')
  })

  it('renders the templates of the app, in the locale of the request', async () => {
    const { outbox, mailer } = setup()
    const reset = defineTemplate({
      name: 'reset',
      schema: z.object({ url: z.string(), expiresAt: z.string() }),
      subject: { en: 'Reset', fr: 'Réinitialisation' },
      translations: { body: { en: 'Reset: {{url}}', fr: 'Lien : {{url}}' } },
      html: ({ t }) => `<p>${t('body')}</p>`,
    })

    await createAuthMessages({
      mailer,
      templates: { email: { password_reset: reset } },
    }).send(MESSAGES[2]!, { ...context, locale: 'fr-CA' })

    expect(outbox.last()).toMatchObject({ subject: 'Réinitialisation' })
    expect(outbox.last()?.html).toContain('Lien : https://app.test/')
  })

  it('rejects unknown options, channels and message types', () => {
    const { mailer } = setup()
    expect(() => createAuthMessages({ mailer, layout: 1 } as never)).toThrow(
      'createAuthMessages(): unknown option "layout".'
    )
    expect(() =>
      createAuthMessages({ mailer, templates: { push: {} } as never })
    ).toThrow('createAuthMessages(): unknown channel "templates.push".')
    expect(() =>
      createAuthMessages({
        mailer,
        templates: { sms: { password_reset: () => '' } as never },
      })
    ).toThrow(
      'createAuthMessages(): unknown message type "templates.sms.password_reset".'
    )
  })

  it('sends the SMS codes with the SMS sender, never the mailer', async () => {
    const { outbox, mailer } = setup()
    const texts: { to: string; text: string }[] = []
    const messages = createAuthMessages({
      mailer,
      sms: { send: async (sms) => void texts.push(sms) },
      templates: {
        sms: {
          mfa_code: ({ code }, { locale }) =>
            locale === 'fr' ? `Code : ${code}` : `Code: ${code}`,
        },
      },
    })

    await messages.send(SMS_CODE, context)
    await messages.send(SMS_CODE, { ...context, locale: 'fr' })

    expect(messages.channels).toEqual(['email', 'sms'])
    expect(texts).toEqual([
      { to: '+33612345678', text: 'Code: 123456' },
      { to: '+33612345678', text: 'Code : 123456' },
    ])
    expect(outbox.last()).toBeUndefined()
  })

  it('has a default SMS template, and email only without SMS sender', async () => {
    const { mailer } = setup()
    const texts: string[] = []
    await createAuthMessages({
      mailer,
      sms: { send: async ({ text }) => void texts.push(text) },
    }).send(SMS_CODE, context)
    expect(texts).toEqual(['123456 is your login code. Do not share it.'])

    const emailOnly = createAuthMessages({ mailer })
    expect(emailOnly.channels).toEqual(['email'])
    await expect(emailOnly.send(SMS_CODE, context)).rejects.toThrow(
      'createAuthMessages(): an SMS code needs the sms option.'
    )
  })
})
