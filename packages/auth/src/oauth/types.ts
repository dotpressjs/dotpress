/** A link between a user and an account of an identity provider. */
export interface StoredIdentity {
  id: string
  userId: string
  /** Provider id: `google`, `github`, or the id of a custom provider. */
  provider: string
  /** Account id at the provider (`sub`). */
  subject: string
  /** Address given by the provider at the last login, if any. */
  email: string | null
  /** Provider tokens, sealed by the secret box (`oauth.storeTokens`). */
  tokens: string | null
  createdAt: Date
  lastUsedAt: Date | null
}

export type NewIdentity = Omit<
  StoredIdentity,
  'id' | 'createdAt' | 'lastUsedAt'
>

/** Identities store: OAuth accounts linked to the users. */
export interface IdentityStore {
  /** The identity of a provider account; `undefined` when not linked. */
  find(input: {
    provider: string
    subject: string
  }): Promise<StoredIdentity | undefined>
  /** Identities of a user, oldest first. */
  listByUser(userId: string): Promise<StoredIdentity[]>
  /**
   * Links a provider account. Atomic: `'taken'` when the provider account
   * is already linked (unique `provider` and `subject`).
   */
  create(identity: NewIdentity): Promise<{ id: string } | 'taken'>
  /** Records a login: its date, the address and the sealed tokens. */
  update(
    id: string,
    patch: { lastUsedAt: Date; email: string | null; tokens?: string | null }
  ): Promise<void>
  delete(id: string): Promise<void>
}

/** Tokens of a provider, for the calls of the app to its API. */
export interface OAuthProviderTokens {
  accessToken: string
  refreshToken?: string
  /** Seconds since the epoch. */
  expiresAt?: number
  scope?: string
}

/** The account of a user at a provider, after a callback. */
export interface OAuthProfile {
  /** Account id at the provider. */
  subject: string
  /** Normalized by Dotpress: trimmed, lowercase. */
  email: string | undefined
  /** The provider verified the address. */
  emailVerified: boolean
  name: string | undefined
  picture: string | undefined
  /** Claims of the ID token, or the profile of the provider API. */
  claims: Record<string, unknown>
  tokens: OAuthProviderTokens
}

/** A provider, as the routes see it. */
export interface OAuthProviderInfo {
  id: string
  /** `form_post`: the provider posts the callback (Apple). */
  responseMode: 'query' | 'form_post'
}

/** What a flow keeps between its start and its callback. */
export interface OAuthFlowSecrets {
  state: string
  nonce: string
  codeVerifier: string
}

export interface ResolvedOAuthOptions {
  /** New users sign up through the providers. */
  signUp: boolean
  linking: 'explicit' | 'verified_email'
  storeTokens: boolean
  /**
   * Public URL of the auth routes (`https://api.example.com/auth`): the
   * callback of a provider is `<redirectBaseUrl>/oauth/<provider>/callback`.
   */
  redirectBaseUrl: string
}

/**
 * The OAuth clients of `oauth`, created by `createOAuth()` of
 * `@dotpress/auth/oauth`. The auth keeps the state, the identities and
 * the sessions; the clients talk to the providers.
 */
export interface OAuthFeature {
  readonly options: ResolvedOAuthOptions
  readonly providers: readonly OAuthProviderInfo[]
  /** Fresh `state`, `nonce` and PKCE verifier. */
  createSecrets(): OAuthFlowSecrets
  /** The authorization URL of a provider. */
  authorizationUrl(input: {
    provider: string
    redirectUri: string
    secrets: OAuthFlowSecrets
  }): Promise<URL>
  /**
   * The profile of a callback. Throws `OAUTH_FAILED` (refused or invalid
   * answer of the provider) or `PROVIDER_UNAVAILABLE`.
   */
  callback(input: {
    provider: string
    redirectUri: string
    /** Query (or form) parameters of the callback. */
    parameters: URLSearchParams
    secrets: OAuthFlowSecrets
  }): Promise<OAuthProfile>
}
