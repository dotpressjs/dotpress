import './context.js'

export {
  createAuth,
  type AccountServices,
  type Auth,
  type AuthPasswords,
  type AuthServices,
} from './auth.js'

export type {
  AuthMessage,
  AuthMessageType,
  EmailChangeOptions,
  EmailVerificationOptions,
  HandoffOptions,
  LinksOptions,
  MagicLinkOptions,
  LinkType,
  MessageChannel,
  MessageContext,
  MessagesOptions,
  NewUser,
  NewVerificationToken,
  PasswordResetOptions,
  RedirectsOptions,
  SignUpOptions,
  StoredVerificationToken,
  VerificationPurpose,
  VerificationTokenQuery,
  VerificationTokenStore,
} from './accounts/types.js'
export type { ServiceContext } from './accounts/shared.js'
export type {
  SignUpInput,
  SignUpResult,
  SignUpService,
} from './accounts/sign-up.js'
export type {
  EmailVerificationResult,
  EmailVerificationService,
} from './accounts/email-verification.js'
export type {
  PasswordResetResult,
  PasswordResetService,
} from './accounts/password-reset.js'
export type {
  ChangePassword,
  PasswordChangeInput,
} from './accounts/password-change.js'
export type { EmailChangeService } from './accounts/email-change.js'
export type { MagicLinkService } from './accounts/magic-link.js'
export type { HandoffIssueInput, HandoffService } from './accounts/handoff.js'
export type { LoginResult } from './accounts/login.js'

export {
  AuthError,
  signUpRejected,
  ssoRejected,
  type AuthErrorCode,
  type AuthRouteErrorCode,
  type MfaErrorCode,
  type PasskeyErrorCode,
  type OAuthErrorCode,
  type SsoErrorCode,
} from './core/errors.js'

export type {
  AuthEvent,
  LoginFailureEvent,
  LoginFailureReason,
  LoginLockedEvent,
  LoginSucceededEvent,
  PasswordChangedEvent,
  PasswordRehashedEvent,
  PasswordResetEvent,
  PasswordResetRequestedEvent,
  SessionCreatedEvent,
  SessionRevokedAllEvent,
  SessionRevokedEvent,
  SessionTokenReuseDetectedEvent,
  UserEmailChangedEvent,
  MagicLinkRequestedEvent,
  UserEmailChangeRequestedEvent,
  UserEmailVerifiedEvent,
  UserSignedUpEvent,
  MfaChallengeCreatedEvent,
  MfaFactorAddedEvent,
  MfaFactorRemovedEvent,
  MfaFailedEvent,
  MfaPrimaryChangedEvent,
  MfaRecoveryCodeUsedEvent,
  MfaRecoveryCodesRegeneratedEvent,
  MfaSucceededEvent,
  SessionStepUpEvent,
  TrustedDeviceCreatedEvent,
  TrustedDeviceRevokedEvent,
  PasskeyCounterInvalidEvent,
  PasskeyRegisteredEvent,
  PasskeyRemovedEvent,
  IdentityLinkedEvent,
  IdentityUnlinkedEvent,
  SsoLoginFailedEvent,
  SsoLoginSucceededEvent,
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

export type {
  MfaChallenge,
  MfaChallengeFactor,
  MfaFactor,
  MfaFactorType,
  MfaMethod,
  MfaOptions,
  MfaRequirement,
  MfaStore,
  NewMfaFactor,
  SmsNumberFilter,
  TotpOptions,
  TrustedDevice,
  TrustedDeviceStore,
} from './mfa/types.js'
export type {
  MfaFactorInfo,
  MfaLoginResult,
  MfaService,
  SentCode,
  StepUpService,
  TrustedDevicesService,
} from './mfa/service.js'
export type {
  NewPasskey,
  PasskeyDescriptor,
  PasskeyDeviceType,
  PasskeysFeature,
  PasskeysOptions,
  PasskeyStore,
  ResolvedPasskeysOptions,
  StoredPasskey,
  VerifiedPasskeyAssertion,
  VerifiedPasskeyRegistration,
  WebAuthnJson,
} from './passkeys/types.js'
export type {
  PasskeyChallenge,
  PasskeyInfo,
  PasskeysService,
} from './passkeys/service.js'
export type {
  IdentityStore,
  NewIdentity,
  OAuthFeature,
  OAuthFlowSecrets,
  OAuthProfile,
  OAuthProviderInfo,
  OAuthProviderTokens,
  ResolvedOAuthOptions,
  StoredIdentity,
} from './oauth/types.js'
export type {
  IdentityInfo,
  OAuthCallbackResult,
  OAuthMode,
  OAuthService,
} from './oauth/service.js'
export type {
  OidcSsoConnection,
  ResolvedSsoOptions,
  SamlSsoConnection,
  SsoConnection,
  SsoDiscovery,
  SsoFeature,
  SsoFlow,
  SsoProfile,
  SsoProtocol,
  SsoResolvedUser,
  SsoResolveUserInput,
  SsoUrls,
} from './sso/types.js'
export type { SsoCallbackResult, SsoMode, SsoService } from './sso/service.js'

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
  BeforeSessionResult,
  SessionRejection,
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
