import { iso, type Database } from './database.ts'

/**
 * How long the revoked or expired records stay: longer than an access
 * token lives, so that a token of a revoked session is still refused by
 * `isSessionRevoked()` until it expires.
 */
const RETENTION_MS = 24 * 60 * 60 * 1000

/**
 * Deletes the rows that no longer serve: rate limit counters and SAML
 * replay marks whose window ended, verification tokens, invitations,
 * trusted devices, refresh tokens and sessions expired or revoked for a
 * day. The used refresh tokens of a live session stay until they expire:
 * a reuse revokes the session. `server.ts` runs it at startup, then every
 * hour. Returns the number of rows deleted.
 */
export const pruneExpired = (db: Database, now = new Date()) =>
  db.run(() =>
    db.atomic(() => {
      const current = iso(now)
      const cutoff = iso(new Date(now.getTime() - RETENTION_MS))
      return [
        db.write('DELETE FROM rate_limits WHERE reset_at <= ?', current),
        db.write(
          'DELETE FROM verification_tokens WHERE expires_at < ?',
          cutoff
        ),
        db.write('DELETE FROM invitations WHERE expires_at < ?', cutoff),
        db.write(
          'DELETE FROM trusted_devices WHERE expires_at < ? OR revoked_at < ?',
          cutoff,
          cutoff
        ),
        db.write(
          'DELETE FROM refresh_tokens WHERE expires_at < ? OR revoked_at < ?',
          cutoff,
          cutoff
        ),
        // Without an absolute timeout, a session ends with its last
        // refresh token.
        db.write(
          `DELETE FROM sessions WHERE expires_at < ? OR revoked_at < ?
             OR (last_active_at < ? AND NOT EXISTS (
               SELECT 1 FROM refresh_tokens WHERE session_id = sessions.id))`,
          cutoff,
          cutoff,
          cutoff
        ),
      ].reduce((total, count) => total + count, 0)
    })
  )
