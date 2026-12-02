# @dotpress/sms

## 2.0.0-beta.2

No changes in this release.

## 2.0.0-beta.1

### Minor Changes

- [#46](https://github.com/dotpressjs/dotpress/pull/46) [`f82a6b3`](https://github.com/dotpressjs/dotpress/commit/f82a6b34fadff8218290472858eccbdccfb2f906) Thanks [@renoguyon](https://github.com/renoguyon)! - New package `@dotpress/sms`: SMS with interchangeable providers, called with `fetch` (no SDK, no dependency, runtime-agnostic).
  
  - `createSms({ provider, from, logger? })` returns a client whose `send({ to, text, from? })` checks the recipient (E.164), sends the message and returns the `messageId` of the provider. `from` is the default sender, required. The client fits the `sms` option of `createAuthMessages()` of `@dotpress/auth/messages`.
  - Providers, one entry each: `createTwilioProvider()` (`@dotpress/sms/twilio`), `createTelnyxProvider()` (`/telnyx`), `createVonageProvider()` (`/vonage`, Messages API), `createOvhcloudProvider()` (`/ovhcloud`, signed requests), `createBrevoProvider()` (`/brevo`, transactional SMS), `createSnsProvider()` (`/aws-sns`, requests signed with Signature Version 4); `createMemoryProvider()` and `createConsoleProvider()` for tests and development.
  - Errors `SmsMessageError` (invalid phone number, sender or text) and `SmsSendError` (`provider`, `status`, `cause`), extending `SmsError`.
