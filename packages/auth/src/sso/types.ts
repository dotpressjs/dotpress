import type { RateLimitStore } from '@dotpress/core'

/** An OpenID Connect connection of a tenant. */
export interface OidcSsoConnection {
  id: string
  protocol: 'oidc'
  /** Issuer of the IdP, for the discovery. */
  issuer: string
  clientId: string
  clientSecret: string
  /** Defaults to `openid email profile`. */
  scopes?: readonly string[]
  /**
   * The IdP verifies the addresses it sends, but its ID tokens have no
   * `email_verified` claim: the profile has `emailVerified: true` with an
   * email when the claim is absent. A claim other than `true` (`false`)
   * still leaves the address unverified. Defaults to `false`.
   */
  trustEmail?: boolean
  enabled: boolean
}

/** A SAML 2.0 connection of a tenant. */
export interface SamlSsoConnection {
  id: string
  protocol: 'saml'
  idpEntityId: string
  /** Single sign-on URL of the IdP (HTTP-Redirect binding). */
  idpSsoUrl: string
  /** Signing certificates of the IdP (PEM or base64): several during a rotation. */
  idpCertificates: readonly string[]
  /** Signs the AuthnRequests (with `createSamlProtocol({ signingKey })`). */
  signRequests?: boolean
  /** Requires a signed assertion, not only a signed response. Defaults to `true`. */
  wantAssertionsSigned?: boolean
  /** Accepts responses without AuthnRequest (IdP-initiated). Defaults to `false`. */
  allowIdpInitiated?: boolean
  /**
   * The IdP verifies the addresses it sends: the profile has
   * `emailVerified: true` with an email. Defaults to `false`.
   */
  trustEmail?: boolean
  enabled: boolean
}

export type SsoConnection = OidcSsoConnection | SamlSsoConnection

/** The user of an assertion or an ID token. */
export interface SsoProfile {
  /** `sub` (OIDC) or a persistent `NameID` (SAML; transient ones are refused). */
  subject: string
  /** Normalized by Dotpress: trimmed, lowercase. */
  email: string | undefined
  /**
   * OIDC: `email_verified`, or an absent claim when the connection has
   * `trustEmail`. SAML: `true` with an email when the connection has
   * `trustEmail`.
   */
  emailVerified: boolean
  name: string | undefined
  /** ID token claims, or SAML attributes. */
  attributes: Record<string, unknown>
  /** The IdP reports a multi-factor authentication (`amr`, `AuthnContext`). */
  mfa: boolean
}

/** URLs of a connection at the service provider (Dotpress). */
export interface SsoUrls {
  /** OIDC callback, or SAML Assertion Consumer Service. */
  callback: string
  /** SAML entity ID of the service provider. */
  entityId: string
}

/** Values kept between the start and the end of a flow, sealed in a cookie. */
export type SsoFlow = Readonly<Record<string, string>>

/**
 * A protocol of the connections: OIDC (built in `createSso()`) or SAML
 * (`createSamlProtocol()` of `@dotpress/auth/saml`).
 */
export interface SsoProtocol {
  readonly protocol: SsoConnection['protocol']
  /** The URL of the IdP, and the values its end needs. */
  start(input: {
    connection: SsoConnection
    urls: SsoUrls
  }): Promise<{ url: URL; flow: SsoFlow }>
  /**
   * The profile of a callback. `flow` is `undefined` for a response
   * without request (IdP-initiated). Throws `SSO_ASSERTION_INVALID` or
   * `PROVIDER_UNAVAILABLE` (an `AuthError`).
   */
  finish(input: {
    connection: SsoConnection
    urls: SsoUrls
    /** Query (OIDC) or form (SAML) parameters of the callback. */
    parameters: URLSearchParams
    flow: SsoFlow | undefined
    /**
     * Records an assertion ID until `expiresAt`: `false` when it was
     * already recorded (replay).
     */
    remember(id: string, expiresAt: Date): Promise<boolean>
  }): Promise<SsoProfile>
  /** Service provider metadata (SAML). */
  metadata?(input: { connection: SsoConnection; urls: SsoUrls }): string
}

/** SSO routing of an email domain. */
export interface SsoDiscovery {
  connectionId: string
  /** Blocks the other ways to log in and to sign up for the address. */
  enforced: boolean
}

export interface SsoResolveUserInput {
  connection: SsoConnection
  profile: SsoProfile
  /** The user already linked to this IdP account, if any. */
  existingUserId: string | undefined
  /** Provider id of the identity: `sso:<connectionId>`. */
  provider: string
}

/** The user of a login; `created` records `user.signed_up`. */
export interface SsoResolvedUser {
  userId: string
  created?: boolean
}

export interface ResolvedSsoOptions {
  /** IdP MFA counts as MFA (`amr` gets `mfa`). */
  trustIdpMfa: boolean
  /** SAML assertion IDs: required with a SAML protocol. */
  replayStore: RateLimitStore | undefined
  /**
   * Public URL of the auth routes (`https://api.example.com/auth`): the
   * routes of a connection are under `<baseUrl>/sso/<connectionId>`.
   */
  baseUrl: string
}

/**
 * The SSO of `sso`, created by `createSso()` of `@dotpress/auth/sso`. The
 * auth keeps the state cookie, the identities, the enforcement and the
 * sessions; the protocols talk to the IdPs.
 */
export interface SsoFeature {
  readonly options: ResolvedSsoOptions
  /** An enabled connection, or `undefined`. */
  findConnection(connectionId: string): Promise<SsoConnection | undefined>
  /** Routing of an address; absent without `discover`. */
  readonly discover:
    ((email: string) => Promise<SsoDiscovery | undefined>) | undefined
  resolveUser(input: SsoResolveUserInput): Promise<SsoResolvedUser>
  /** The protocol of a connection. */
  protocolOf(connection: SsoConnection): SsoProtocol
}
