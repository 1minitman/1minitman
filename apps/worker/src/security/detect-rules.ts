import type { DetectRule, DetectThresholds, SprayingThresholds } from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';

// The detection rules `security.detect` evaluates (MOD-17-WRK-02, P-0846; TRX-620; plan §3.1, §4.2,
// rules 7 and 8; [ADM A32]). Each rule reads a source that stores what it counts, groups it by the
// subject it names, and returns the subjects over the threshold with their evidence: counts only,
// never an address, a hash or a member. P-0846 builds the two sign-in rules; the other six are
// P-0847 (each with its source verified first, or left off with a gap).

/** The /24 (IPv4) or /48 (IPv6) network of an address column, as text. */
export const prefixOf = (column: SQL) =>
  sql`network(set_masklen(${column}, CASE WHEN family(${column}) = 4 THEN 24 ELSE 48 END))::text`;

export interface DetectWindow {
  start: Date;
  end: Date;
}

export interface DetectHit {
  subjectKind: 'ip_prefix';
  subjectValue: string;
  evidence: Record<string, number>;
}

export interface DetectRuleDef<T extends DetectThresholds = DetectThresholds> {
  rule: DetectRule;
  /** The query returning `{ subject, ...counts }` rows over the threshold within the window. */
  query(thresholds: T, window: DetectWindow): SQL;
}

/** Failed password sign-ins for a wrong credential: the attempts both sign-in rules count. */
const failedPasswords = (window: DetectWindow) => sql`
  FROM login_attempts a
 WHERE NOT a.success AND a.method = 'password' AND a.failure_reason = 'invalid_credentials'
   AND a.ip IS NOT NULL
   AND a.created_at >= ${window.start.toISOString()}::timestamptz
   AND a.created_at < ${window.end.toISOString()}::timestamptz`;

/** Credential stuffing: at least `threshold` failed password sign-ins from one network. */
export const credentialStuffing: DetectRuleDef = {
  rule: 'credential_stuffing',
  query: (t, window) => sql`
    SELECT ${prefixOf(sql`a.ip`)} AS subject, count(*)::int AS attempts,
           count(DISTINCT a.identifier_hash)::int AS accounts
      ${failedPasswords(window)}
     GROUP BY 1
    HAVING count(*) >= ${t.threshold}`,
};

/**
 * Password spraying: at least `accounts` distinct accounts failed from one network, each at most
 * `threshold` times (a few tries on many accounts; coordinator, 22 Dec 2026).
 */
export const passwordSpraying: DetectRuleDef<SprayingThresholds> = {
  rule: 'password_spraying',
  query: (t, window) => sql`
    WITH per AS (
      SELECT ${prefixOf(sql`a.ip`)} AS subject, a.identifier_hash, count(*) AS n
        ${failedPasswords(window)}
       GROUP BY 1, 2)
    SELECT subject, count(*)::int AS accounts, sum(n)::int AS attempts,
           max(n)::int AS most_per_account
      FROM per
     GROUP BY subject
    HAVING count(*) >= ${t.accounts} AND max(n) <= ${t.threshold}`,
};

export const LOGIN_RULES = [credentialStuffing, passwordSpraying] as const;

/**
 * The window a run evaluates: aligned to the window's length, so every run inside one window
 * writes the same `window_start` and the unique index keeps one detection per subject (rule 7).
 */
export const windowAt = (now: Date, minutes: number): DetectWindow => {
  const length = minutes * 60_000;
  const start = Math.floor(now.getTime() / length) * length;
  return { start: new Date(start), end: new Date(start + length) };
};
