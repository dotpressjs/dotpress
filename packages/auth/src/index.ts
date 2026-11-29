import './context.js'

export { createAuth, type Auth } from './auth.js'

export {
  AuthError,
  type AuthErrorCode,
  type AuthRouteErrorCode,
} from './core/errors.js'

export {
  generatePasswordHash,
  isPasswordTooLong,
  type PasswordHashOptions,
} from './password/hasher.js'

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
  LoginThrottleOptions,
  LogoutScope,
  NewRefreshToken,
  RateLimit,
  RefreshTokenData,
  RefreshTokenReuseEvent,
  RevokedSession,
  SessionOptions,
  TokenPair,
  TokenSubject,
  UserIdentifiers,
} from './types.js'
