import './context.js'

export { createAuth, type Auth } from './auth.js'

export {
  AuthError,
  type AuthErrorCode,
  type AuthRouteErrorCode,
} from './core/errors.js'

export type {
  AuthEvent,
  AuthMethod,
  LoginFailureEvent,
  LoginFailureReason,
  LoginLockedEvent,
  LoginSucceededEvent,
  PasswordRehashedEvent,
  SessionCreatedEvent,
  SessionRevocationReason,
  SessionRevokedAllEvent,
  SessionRevokedEvent,
  SessionTokenReuseDetectedEvent,
} from './core/events.js'

export {
  createBcryptHasher,
  hashPassword,
  isPasswordTooLong,
  type BcryptHasherOptions,
  type HashPasswordOptions,
  type PasswordHasher,
} from './password/hasher.js'

export type {
  PasswordCheck,
  PasswordIdentifiers,
  PasswordPolicyOptions,
  PasswordRule,
} from './password/policy.js'

export type { PasswordService } from './password/service.js'

export {
  requireAuth,
  requireClient,
  requireRole,
  type AuthenticatedContext,
} from './middlewares.js'

export {
  AUTH_SECURITY_SCHEMES,
  authPlugin,
  type AuthPluginOptions,
  type AuthRouteName,
} from './plugin.js'

export type {
  AdditionalPublicKey,
  AuthCookieOptions,
  AuthOptions,
  AuthSession,
  AuthUser,
  BeforeLoginEvent,
  ClientOptions,
  DataProvider,
  IssuedTokens,
  KeyPairOptions,
  LoginErrorType,
  LoginFailedEvent,
  LoginSuccessEvent,
  LoginRateLimits,
  LogoutScope,
  NewRefreshToken,
  PasswordOptions,
  RateLimit,
  RateLimits,
  RateLimitsOptions,
  RequestMeta,
  SecretKey,
  SecretsOptions,
  RefreshTokenData,
  RefreshTokenReuseEvent,
  RevokedSession,
  SessionOptions,
  TokenPair,
  TokenSubject,
  UserIdentifiers,
} from './types.js'
