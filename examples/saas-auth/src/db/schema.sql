-- Applied at startup: every statement is idempotent. A real app would use
-- migrations instead (one file per change of the schema).
-- Dates are ISO 8601 strings (UTC, milliseconds): they sort as text.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE, -- trimmed and lowercase: the login identifier
  email_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'unverified', 'suspended', 'disabled')),
  password_hash TEXT, -- NULL: no password (SSO, OAuth, magic link, passkey)
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  name TEXT,
  created_at TEXT NOT NULL
);

-- Tenants. An organization claims an email domain, proven with a DNS TXT
-- record; with an SSO connection, the addresses of a verified domain log in
-- with the identity provider of the organization.
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY, -- a slug: also the id of its SSO connection
  name TEXT NOT NULL,
  domain TEXT, -- lowercase email domain, like acme.com
  domain_challenge TEXT, -- value of the TXT record proving the domain
  domain_verified_at TEXT, -- NULL: the domain is a claim, trusted for nothing
  sso_connection TEXT, -- JSON: the OIDC or SAML connection, without id; client secret encrypted
  sso_enforced INTEGER NOT NULL DEFAULT 0, -- 1: no other way in for the domain
  sso_jit INTEGER NOT NULL DEFAULT 0, -- 1: an SSO login creates the member
  sso_tested_at TEXT, -- an owner logged in with the current connection
  created_at TEXT NOT NULL
);
-- Several organizations may claim a domain; one only proves it.
CREATE UNIQUE INDEX IF NOT EXISTS organizations_verified_domain ON organizations (domain)
  WHERE domain_verified_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS memberships (
  organization_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS memberships_user_id ON memberships (user_id);

-- Invitations sent by the owners: the invited address accepts with the
-- token of its email. Only the SHA-256 hash of the token is stored.
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  email TEXT NOT NULL, -- trimmed and lowercase
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT
);
CREATE INDEX IF NOT EXISTS invitations_organization_id ON invitations (organization_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_organization_id ON projects (organization_id);

-- Refresh tokens of @dotpress/auth: only their SHA-256 hash is stored.
-- session_id has no foreign key: a token may outlive its session record.
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  access_token_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS refresh_tokens_session_id ON refresh_tokens (session_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_id ON refresh_tokens (user_id);

-- One row per login: GET /auth/sessions, revocation, step-up, impersonation.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id TEXT,
  method TEXT NOT NULL,
  amr TEXT NOT NULL, -- JSON array
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  expires_at TEXT, -- NULL: no absolute timeout
  mfa_verified_at TEXT,
  reauthenticated_at TEXT,
  actor_id TEXT REFERENCES users (id) ON DELETE CASCADE, -- the impersonator
  ip_address TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions (user_id);

-- Single-use tokens: links sent by email, MFA challenges, handoff codes.
CREATE TABLE IF NOT EXISTS verification_tokens (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE, -- NULL: sign-up by link
  identifier TEXT,
  scope TEXT,
  payload TEXT NOT NULL, -- JSON object
  expires_at TEXT NOT NULL,
  max_attempts INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  consumed_at TEXT -- consumed, or replaced by a newer token
);
CREATE INDEX IF NOT EXISTS verification_tokens_token_hash ON verification_tokens (token_hash);
CREATE INDEX IF NOT EXISTS verification_tokens_user_id ON verification_tokens (user_id, purpose);

CREATE TABLE IF NOT EXISTS mfa_factors (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('totp', 'email', 'sms')),
  label TEXT,
  secret TEXT, -- TOTP secret, encrypted by @dotpress/auth with secrets.keys
  phone_number TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  last_used_step INTEGER -- last TOTP time step: a code is accepted once
);
CREATE INDEX IF NOT EXISTS mfa_factors_user_id ON mfa_factors (user_id);
-- One primary factor per user, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS mfa_factors_primary ON mfa_factors (user_id) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS mfa_recovery_codes_user_id ON mfa_recovery_codes (user_id);

CREATE TABLE IF NOT EXISTS trusted_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  label TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS trusted_devices_user_id ON trusted_devices (user_id);

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  transports TEXT NOT NULL, -- JSON array
  device_type TEXT NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up INTEGER NOT NULL,
  name TEXT NOT NULL,
  aaguid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS passkeys_user_id ON passkeys (user_id);

-- Accounts at OAuth providers and SSO identity providers (sso:<connection>).
CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  tokens TEXT, -- tokens of the provider, encrypted, with oauth.storeTokens
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_user_id ON identities (user_id);

-- Audit log: the events of @dotpress/auth, written in the transaction of
-- their step. No foreign key: the log outlives the users.
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  user_id TEXT,
  session_id TEXT,
  occurred_at TEXT NOT NULL,
  data TEXT NOT NULL -- JSON: the other fields of the event
);
CREATE INDEX IF NOT EXISTS audit_events_user_id ON audit_events (user_id);

-- Rate limit counters, shared by every instance using the database. Also
-- the replay store of the SAML assertions.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at TEXT NOT NULL
);
