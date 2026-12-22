import type { DetectRule, DetectThresholds, SprayingThresholds } from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';

// The detection rules `security.detect` evaluates (MOD-17-WRK-02, P-0846; TRX-620; plan §3.1, §4.2,
// rules 7 and 8; [ADM A32]). Each rule reads a source that stores what it counts, groups it by the
// subject it names, and returns the subjects over the threshold with their evidence: counts only,
// never an address, a hash or a member. P-0846 built the two sign-in rules, P-0847 the other six.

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

/** OTP abuse: at least `threshold` codes sent (`otp_challenges`) to requests from one network. */
export const otpAbuse: DetectRuleDef = {
  rule: 'otp_abuse',
  query: (t, window) => sql`
    SELECT ${prefixOf(sql`o.ip`)} AS subject, count(*)::int AS sends,
           count(DISTINCT o.destination_hash)::int AS destinations
      FROM otp_challenges o
     WHERE o.ip IS NOT NULL
       AND o.created_at >= ${window.start.toISOString()}::timestamptz
       AND o.created_at < ${window.end.toISOString()}::timestamptz
     GROUP BY 1
    HAVING count(*) >= ${t.threshold}`,
};

/** Admin attack: at least `threshold` failed console sign-ins (`admin_login_attempts`) from one network. */
export const adminAttack: DetectRuleDef = {
  rule: 'admin_attack',
  query: (t, window) => sql`
    SELECT ${prefixOf(sql`a.ip`)} AS subject, count(*)::int AS attempts,
           count(DISTINCT a.email_hash)::int AS accounts
      FROM admin_login_attempts a
     WHERE NOT a.success AND a.ip IS NOT NULL
       AND a.created_at >= ${window.start.toISOString()}::timestamptz
       AND a.created_at < ${window.end.toISOString()}::timestamptz
     GROUP BY 1
    HAVING count(*) >= ${t.threshold}`,
};

// The rules read from the per-network request rollups (`api_request_ip_rollups`, P-0772): their
// plan sources store no network (sign-ups, webhook events) or no member scheme (scraping by member
// velocity, GAP-MOD17-16), so each counts what the network did on its routes (coordinator, 22 Dec
// 2026). A route key is the matched route as the metrics record it (`/v1` and `:param` included).

/** `POST /v1/auth/email/start`, "Send a sign-up code" (`member-signup.ts` `emailStartRoute`). */
export const SIGNUP_ROUTE_KEYS = ['/v1/auth/email/start'] as const;
/** The discovery reads: the deck (`discoveryDeckRoute`) and a spec profile (`specProfileRoute`). */
export const SCRAPING_ROUTE_KEYS = ['/v1/discovery/deck', '/v1/specs/:userId'] as const;
/**
 * Every provider's webhook (`/webhooks/:vendor`, `platform/webhooks/routes.ts`). Its 4xx are an
 * invalid signature (401, `webhook_signature_invalid`), an unreadable body (400) or an unknown
 * vendor (404); the rollups count 4xx, not 401 alone.
 */
export const WEBHOOK_ROUTE_KEYS = ['/webhooks/:vendor'] as const;

const ipRollups = (window: DetectWindow, routes: readonly string[] | null) => sql`
  FROM api_request_ip_rollups r
 WHERE r.bucket_start >= ${window.start.toISOString()}::timestamptz
   AND r.bucket_start < ${window.end.toISOString()}::timestamptz
   ${routes ? sql`AND r.route_key = ANY(${`{${routes.join(',')}}`}::text[])` : sql``}`;

/** Sign-up farming: at least `threshold` sign-up codes sent (2xx) to one network. */
export const signupFarming: DetectRuleDef = {
  rule: 'signup_farming',
  query: (t, window) => sql`
    SELECT r.ip_prefix::text AS subject,
           sum(r.requests - r.status_4xx - r.status_5xx)::int AS signups
      ${ipRollups(window, SIGNUP_ROUTE_KEYS)}
     GROUP BY 1
    HAVING sum(r.requests - r.status_4xx - r.status_5xx) >= ${t.threshold}`,
};

/** Scraping: at least `threshold` discovery reads (deck and profiles) from one network. */
export const scraping: DetectRuleDef = {
  rule: 'scraping',
  query: (t, window) => sql`
    SELECT r.ip_prefix::text AS subject, sum(r.requests)::int AS reads
      ${ipRollups(window, SCRAPING_ROUTE_KEYS)}
     GROUP BY 1
    HAVING sum(r.requests) >= ${t.threshold}`,
};

/** Webhook forgery: at least `threshold` refused webhook calls (4xx) from one network. */
export const webhookForgery: DetectRuleDef = {
  rule: 'webhook_forgery',
  query: (t, window) => sql`
    SELECT r.ip_prefix::text AS subject, sum(r.status_4xx)::int AS refused
      ${ipRollups(window, WEBHOOK_ROUTE_KEYS)}
     GROUP BY 1
    HAVING sum(r.status_4xx) >= ${t.threshold}`,
};

/** Error spike: at least `threshold` server errors (5xx) answered to one network, on any route. */
export const errorSpike: DetectRuleDef = {
  rule: 'error_spike',
  query: (t, window) => sql`
    SELECT r.ip_prefix::text AS subject, sum(r.status_5xx)::int AS errors,
           sum(r.requests)::int AS requests
      ${ipRollups(window, null)}
     GROUP BY 1
    HAVING sum(r.status_5xx) >= ${t.threshold}`,
};

/** The eight rules, in the order of `security_detections`' comment. */
export const DETECT_RULE_DEFS = [
  credentialStuffing,
  passwordSpraying,
  otpAbuse,
  signupFarming,
  scraping,
  webhookForgery,
  errorSpike,
  adminAttack,
] as const;

/**
 * The window a run evaluates: aligned to the window's length, so every run inside one window
 * writes the same `window_start` and the unique index keeps one detection per subject (rule 7).
 */
export const windowAt = (now: Date, minutes: number): DetectWindow => {
  const length = minutes * 60_000;
  const start = Math.floor(now.getTime() / length) * length;
  return { start: new Date(start), end: new Date(start + length) };
};
