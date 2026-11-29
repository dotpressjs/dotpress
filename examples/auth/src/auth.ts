import {
  createAuth,
  type KeyPairOptions,
  type PasswordHasher,
} from '@dotpress/auth'
import { createAuthMessages } from '@dotpress/auth/messages'
import type { Mailer } from '@dotpress/mailer'
import type { Store } from './store.ts'

// Type of ctx.user: what dataProvider.findUserById() returns.
declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    roles: string[]
  }
}

export interface AuthOptions {
  keys: KeyPairOptions
  store: Store
  /** `iss` claim of the tokens: the URL of the API, per environment. */
  issuer: string
  /** URL of the app the links of the emails open, like `/verify-email`. */
  appUrl: string
  /** Sends the emails: verification, password reset, email change. */
  mailer: Mailer
  /** Password hasher. Defaults to bcrypt, cost 12 (about 200 ms per login). */
  passwordHasher?: PasswordHasher
}

export const createAuthService = ({
  keys,
  store,
  issuer,
  appUrl,
  mailer,
  passwordHasher,
}: AuthOptions) =>
  createAuth({
    keys,
    issuer,
    dataProvider: store.dataProvider,
    password: {
      ...(passwordHasher !== undefined && { hasher: passwordHasher }),
      // Long passwords rather than complex ones.
      policy: { minLength: 12 },
    },
    // Clients choose at login: { mode: 'cookie' } for browsers (both tokens
    // in httpOnly cookies, out of reach of the JavaScript of the page), the
    // body otherwise (mobile apps, other services).
    cookies: { enabled: true, accessTokenInCookie: true },
    // Account features, over the users and tokens stores of the data
    // provider. The emails use the default templates, in English.
    messages: createAuthMessages({ mailer }),
    links: { baseUrl: appUrl },
    // POST /auth/sign-up. The session starts at login, once the email is
    // verified.
    signUp: { mode: 'open', autoLogin: false },
    // POST /auth/email/verify and /auth/email/resend; unverified accounts
    // cannot log in.
    emailVerification: { required: true },
    // POST /auth/password/forgot and /auth/password/reset.
    passwordReset: true,
    // POST /auth/email/change and /auth/email/change/confirm.
    emailChange: true,
  })
