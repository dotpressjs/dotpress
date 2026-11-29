import {
  createAuth,
  type KeyPairOptions,
  type PasswordHasher,
} from '@dotpress/auth'
import type { Database } from '../../db/database.ts'
import type { User, UserRepository } from '../users/repository.ts'
import { createDataProvider } from './data-provider.ts'

// Type of ctx.user: what dataProvider.findUserById() returns.
declare module '@dotpress/auth' {
  interface AuthUser {
    id: string
    email: string
    name: string
    locale: User['locale']
    createdAt: string
  }
}

export interface AuthOptions {
  db: Database
  users: UserRepository
  keys: KeyPairOptions
  /** `iss` claim: the public URL of the API. */
  issuer: string
  /** Password hasher. Defaults to bcrypt, cost 12 (about 200 ms per login). */
  passwordHasher?: PasswordHasher | undefined
}

/** The authentication service: tokens in the body, refresh token rotation. */
export const createAuthService = ({
  db,
  users,
  keys,
  issuer,
  passwordHasher,
}: AuthOptions) =>
  createAuth({
    keys,
    issuer,
    dataProvider: createDataProvider(db, users),
    ...(passwordHasher !== undefined && {
      password: { hasher: passwordHasher },
    }),
  })
