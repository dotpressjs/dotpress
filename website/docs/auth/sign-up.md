# Sign-up

`signUp` adds `POST /auth/sign-up`: an account with an email address and a password. It needs [messages and links](./messages), and the `users` and `tokens` [stores](./data-provider#the-stores).

```ts
createAuth({
  // …
  messages: { send },
  links: { baseUrl: 'https://app.example.com' },
  signUp: {
    mode: 'open', // 'open' | 'invite_only' | 'closed'
    schema: (z) => ({ firstName: z.string().max(100) }),
  },
  emailVerification: { required: true },
})
```

```http
POST /auth/sign-up
{ "email": "grace@example.com", "password": "…", "firstName": "Grace", "redirectTo": "https://app.example.com/welcome" }

202 { "status": "verification_sent" }
```

1. The password is checked against the [password policy](./passwords#password-policy): `400 WEAK_PASSWORD` with `data.rule`.
2. `users.create({ email, passwordHash, emailVerified: false, method: 'password', extra }, meta)` creates the account, inside the transaction of the step. `extra` holds the fields of `signUp.schema`, validated with the body.
3. With `emailVerification`, a verification link is sent (`email_verification`).
4. The `user.signed_up` event is recorded.

The address is trimmed and lowercased before it reaches the data provider.

## Existing addresses

The address of an existing account gets the same answer, `202`, in a comparable time: nothing is written, and its owner receives a `sign_up_existing_account` message instead, with a password reset link when `passwordReset` is on. A sign-up form never reveals which addresses have an account.

An address of a domain that logs in with its IdP ([SSO enforcement](./sso#discovery-and-enforcement)) answers `403 SSO_REQUIRED`, with `data.connectionId`.

## Starting a session

`signUp.autoLogin` (default: `true`, unless `emailVerification.required`) starts a session at sign-up: the answer is the one of a login, `200 { status: 'authenticated', userId, accessToken, … }`, with `mode: 'cookie'` too. An existing address still gets `202`.

With `emailVerification.required`, the session starts once the email is verified: see `emailVerification.autoLogin` in [Email verification](./email-verification).

## Invitations and consents

`users.create()` runs in the transaction of the step: consume an invitation, record the accepted terms, create a workspace there. Throw `signUpRejected(reason)` to reject the sign-up: the route answers `400 SIGN_UP_REJECTED` with `data.reason`, and the transaction is rolled back.

```ts
import { signUpRejected } from '@dotpress/auth'

users: {
  async create({ email, passwordHash, extra }, meta) {
    const invitation = await db.invitations.consume(extra.invitationCode)
    if (!invitation) throw signUpRejected('INVITATION_INVALID')
    return { userId: await db.users.insert({ email, passwordHash, workspaceId: invitation.workspaceId }) }
  },
}
```

`mode: 'invite_only'` documents that the sign-up needs an invitation, a field of `schema`; checking it is the job of `users.create()`. `mode: 'closed'` answers `403 SIGN_UP_DISABLED`.

## Rate limit

5 sign-ups per hour per IP address (`rateLimits.signUp.ip`), then `429 TOO_MANY_REQUESTS` with `Retry-After`.

## Service

`auth.signUp.register({ email, password, extra?, redirectTo?, meta?, locale? })` does the same outside the routes: an import script, an admin console. It returns `{ status: 'verification_sent' | 'accepted' }`, or `{ status: 'authenticated', userId, tokens }`.
