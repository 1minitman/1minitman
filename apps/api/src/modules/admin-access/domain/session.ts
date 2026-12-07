import { createHash, randomBytes } from 'node:crypto';

// Admin session tokens (MOD-01-API-01; [TR §7.1], [ADM §1.1]). The browser holds the token in
// the session cookie; the database holds only its SHA-256 (`admin_sessions.token_hash`), so a
// copy of the table cannot sign anyone in.

/** Absolute session length: `admin_sessions.expires_at` is at most created + 8 h (CHECK). */
export const ADMIN_SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;

/** Default idle window while `admin.session_idle_minutes` is unread (its seeded value). */

/** 32 random bytes, base64url: 256 bits, cookie-safe without escaping. */
export const generateSessionToken = (): string => randomBytes(32).toString('base64url');

/** What is stored and looked up: never the token itself. */
export const hashSessionToken = (token: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(token, 'utf8').digest());

/** Accepts only the shape `generateSessionToken` produces, so junk never reaches the database. */
export const isWellFormedToken = (token: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(token);

export interface SessionTimes {
  idleExpiresAt: Date;
  expiresAt: Date;
}

/** Idle and absolute expiry of a session that starts (or is touched) at `now`. */
export const sessionTimes = (
  now: Date,
  idleMinutes: number,
  createdAt: Date = now,
): SessionTimes => {
  // A bad config read must not reach the insert as an invalid date.
  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) {
    throw new RangeError(`idleMinutes must be a positive number, got ${idleMinutes}`);
  }
  const expiresAt = new Date(createdAt.getTime() + ADMIN_SESSION_ABSOLUTE_MS);
  const idle = new Date(now.getTime() + idleMinutes * 60_000);
  return { idleExpiresAt: idle < expiresAt ? idle : expiresAt, expiresAt };
};

export type SessionState = 'live' | 'revoked' | 'idle' | 'expired';

/** Why a stored session can or cannot be used at `now`. */
export const sessionState = (
  row: { revokedAt: Date | null; idleExpiresAt: Date; expiresAt: Date },
  now: Date,
): SessionState => {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt <= now) return 'expired';
  if (row.idleExpiresAt <= now) return 'idle';
  return 'live';
};
