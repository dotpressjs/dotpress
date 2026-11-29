import {
  createMailer,
  createMemoryProvider,
  defineTemplate,
} from '@dotpress/mailer'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AuthMessage, DataProvider } from '../src/index.js'
import { createMailerMessages } from '../src/mailer/index.js'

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
    type: 'email_change',
    to: 'ada@lovelace.dev',
    userId: 'u1',
    url: 'https://app.test/confirm-email-change?token=jkl',
    token: 'jkl',
    expiresAt,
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

describe('createMailerMessages()', () => {
  it.each(MESSAGES)(
    'sends $type with its default template',
    async (message) => {
      const { outbox, mailer } = setup()

      await createMailerMessages(mailer).send(message, context)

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

  it('renders the templates of the app, in the locale of the request', async () => {
    const { outbox, mailer } = setup()
    const reset = defineTemplate({
      name: 'reset',
      schema: z.object({ url: z.string(), expiresAt: z.string() }),
      subject: { en: 'Reset', fr: 'Réinitialisation' },
      translations: { body: { en: 'Reset: {{url}}', fr: 'Lien : {{url}}' } },
      html: ({ t }) => `<p>${t('body')}</p>`,
    })

    await createMailerMessages(mailer, {
      templates: { password_reset: reset },
    }).send(MESSAGES[2]!, { ...context, locale: 'fr-CA' })

    expect(outbox.last()).toMatchObject({ subject: 'Réinitialisation' })
    expect(outbox.last()?.html).toContain('Lien : https://app.test/')
  })

  it('rejects unknown options and message types', () => {
    const { mailer } = setup()
    expect(() => createMailerMessages(mailer, { layout: 1 } as never)).toThrow(
      'createMailerMessages(): unknown option "layout".'
    )
    expect(() =>
      createMailerMessages(mailer, { templates: { welcome: 1 } as never })
    ).toThrow(
      'createMailerMessages(): unknown message type "templates.welcome".'
    )
  })

  it('refuses the SMS codes, which are not emails', async () => {
    const { outbox, mailer } = setup()
    await expect(
      createMailerMessages(mailer).send(
        {
          type: 'mfa_code',
          channel: 'sms',
          to: '+33612345678',
          userId: 'u1',
          code: '123456',
          purpose: 'login',
          expiresAt,
        },
        context
      )
    ).rejects.toThrow('createMailerMessages(): it delivers emails only')
    expect(outbox.last()).toBeUndefined()
  })
})
