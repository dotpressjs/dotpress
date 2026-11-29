import './context.js'

export { createAuth, type Auth } from './auth.js'

export {
  AuthError,
  type AuthErrorCode,
  type AuthRouteErrorCode,
} from './core/errors.js'

export type {
  AuthEvent,
  LoginFailureEvent,
  LoginFailureReason,
  LoginLockedEvent,
  LoginSucceededEvent,
  PasswordRehashedEvent,
  SessionCreatedEvent,
  SessionRevokedAllEvent,
  SessionRevokedEvent,
  SessionTokenReuseDetectedEvent,
} from './core/events.js'

export type {
  ImpersonateOptions,
  SessionsService,
} from './core/sessions-api.js'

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
  forbidImpersonation,
  requireAuth,
  requireAuthMethod,
  requireClient,
  requireMfa,
  requireRecentAuth,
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
  AccountStatus,
  AdditionalPublicKey,
  AmrValue,
  AuthAccount,
  AuthCookieOptions,
  AuthMethod,
  AuthOptions,
  AuthSession,
  AuthUser,
  BeforeLoginEvent,
  BeforeSessionEvent,
  ClaimsInput,
  ClientOptions,
  DataProvider,
  IssuedTokens,
  KeyPairOptions,
  LoginErrorType,
  LoginFailedEvent,
  LoginRateLimits,
  LoginSuccessEvent,
  LogoutScope,
  NewRefreshToken,
  NewSession,
  PasswordOptions,
  RateLimit,
  RateLimits,
  RateLimitsOptions,
  RefreshTokenData,
  RefreshTokenReuseEvent,
  RequestMeta,
  RevokedSession,
  SecretKey,
  SecretsOptions,
  SessionActor,
  SessionOptions,
  SessionRevocationReason,
  SessionSettings,
  SessionStore,
  StoredSession,
  TokenPair,
  TokenSubject,
  UserIdentifiers,
  UserStore,
} from './types.js'
