/**
 * The idle clock of a console session (admin spec A03, rule 18). The times are the server's:
 * `idle_expires_at` moves only on keep-alive, and never past `expires_at`, the absolute end.
 * The warning starts `warningMinutes` before the idle expiry (`session_idle_warning_minutes`).
 */
export type IdlePhase =
  /** Nothing to show. */
  | 'active'
  /** "Still there?": keep-alive moves the expiry on. */
  | 'warning'
  /** The absolute end is near: keep-alive cannot move it, so only the time left is said. */
  | 'ending'
  /** The idle expiry has passed: the session is locked on the API. */
  | 'locked'
  /** The absolute end has passed. */
  | 'ended';

export interface SessionTimes {
  idleExpiresAt: number;
  expiresAt: number;
}

export const idlePhase = (
  now: number,
  { idleExpiresAt, expiresAt }: SessionTimes,
  /** Null when the setting could not be read: then nothing warns, and the API still locks. */
  warningMinutes: number | null,
): IdlePhase => {
  if (now >= expiresAt) return 'ended';
  if (now >= idleExpiresAt) return 'locked';
  if (warningMinutes === null || warningMinutes <= 0) return 'active';
  if (now < idleExpiresAt - warningMinutes * 60_000) return 'active';
  // Keep-alive caps the idle expiry at the absolute end: there it has nothing left to give.
  return idleExpiresAt >= expiresAt ? 'ending' : 'warning';
};

/**
 * The time left in whole minutes, to the nearest one, so the text changes once a minute at most
 * (A03: a countdown read out more often than every 30 seconds is noise). 0 means under a minute.
 */
export const minutesLeft = (now: number, until: number): number => {
  const left = until - now;
  return left < 60_000 ? 0 : Math.round(left / 60_000);
};

/** Real activity is reported to the API at most this often (rule 18). */
export const KEEP_ALIVE_EVERY_MS = 60_000;
