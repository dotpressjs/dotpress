# @dotpress/sms

SMS for [Dotpress](https://dotpress.dev), with interchangeable providers: Twilio, Telnyx, Vonage, OVHcloud, Brevo and Amazon SNS. Every provider calls its API with `fetch`: no SDK, no dependency. Works without a Dotpress app: in a script, a worker or a Lambda function.

> 🚧 Dotpress V2 is in beta (`2.0.0-beta`): the API is complete, and changes before 2.0.0 only from feedback.

```sh
npm install @dotpress/sms
```

```ts
import { createSms } from '@dotpress/sms'
import { createTwilioProvider } from '@dotpress/sms/twilio'

const sms = createSms({
  provider: createTwilioProvider({
    accountSid: process.env.TWILIO_ACCOUNT_SID!,
    authToken: process.env.TWILIO_AUTH_TOKEN!,
  }),
  from: '+15005550006',
})

await sms.send({ to: '+33612345678', text: '123456 is your login code.' })
```

The client fits the `sms` option of `createAuthMessages()` of `@dotpress/auth/messages`, which sends the codes of the SMS second factor: `createAuthMessages({ mailer, sms })`.

## Providers

| Provider | Import |
| --- | --- |
| `createMemoryProvider()` (tests), `createConsoleProvider()` (development) | `@dotpress/sms` |
| `createTwilioProvider({ accountSid, authToken })` | `@dotpress/sms/twilio` |
| `createTelnyxProvider({ apiKey })` | `@dotpress/sms/telnyx` |
| `createVonageProvider({ apiKey, apiSecret })` | `@dotpress/sms/vonage` |
| `createOvhcloudProvider({ applicationKey, applicationSecret, consumerKey, serviceName })` | `@dotpress/sms/ovhcloud` |
| `createBrevoProvider({ apiKey })` | `@dotpress/sms/brevo` |
| `createSnsProvider({ region, credentials })` | `@dotpress/sms/aws-sns` |

## Documentation

- [SMS](https://dotpress.dev/services/sms): sending, providers, testing
- [SMS reference](https://dotpress.dev/reference/sms): every option, the settings of each provider, errors

## License

MIT
