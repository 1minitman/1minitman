// The checks and summaries of the platform admin endpoints (MOD-02-API-06; rules 15–17, 23;
// GAP-MOD02-24 to GAP-MOD02-29, TRX-136), kept free of the database so they are tested alone.

/**
 * The key pattern of `jsonb_has_secret_keys()` (baseline schema), checked before the database
 * does so the admin gets a field error, not a 500. Keep it equal to the SQL function.
 */
const SECRET_KEY = /(secret|password|passwd|api_?key|token|private_?key|credential|auth_?key)/i;

/**
 * Rule 16: the JSON path of the first secret-like key in vendor settings, at any depth, or null.
 * The database CHECK refuses the same keys.
 */
export const secretKeyPath = (value: unknown, path = 'settings'): string | null => {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = secretKeyPath(item, `${path}.${index}`);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) return `${path}.${key}`;
      const found = secretKeyPath(item, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
};

/** An IANA time zone the runtime knows (`Africa/Lagos`). */
export const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone.includes('/') || zone === 'UTC';
  } catch {
    return false;
  }
};

export const MARKET_OPEN_STATUSES = ['live', 'beta'] as const;
export const EMERGENCY_NUMBER_UNVERIFIED = 'emergency_number_unverified';

export interface MarketWarning {
  code: typeof EMERGENCY_NUMBER_UNVERIFIED;
  detail: string;
}

/**
 * Rule 23: moving a city to `live` or `beta` warns when its country has no verified emergency
 * number. A warning only: the request still goes for approval (GAP-MOD02-29).
 */
export const cityWarnings = (
  nextStatus: string | null | undefined,
  country: { iso2: string; emergency_number_verified_at: unknown } | null,
): MarketWarning[] =>
  nextStatus && (MARKET_OPEN_STATUSES as readonly string[]).includes(nextStatus) && country
    ? country.emergency_number_verified_at
      ? []
      : [
          {
            code: EMERGENCY_NUMBER_UNVERIFIED,
            detail: `${country.iso2} has no verified emergency number`,
          },
        ]
    : [];

export type VendorHealthStatus = 'ok' | 'failing' | 'not_monitored';

export interface VendorHealth {
  status: VendorHealthStatus;
  last_checked_at: string | null;
  latency_ms: number | null;
  checks_24h: number;
  ok_rate_24h: number | null;
}

/**
 * A vendor card's health (GAP-MOD02-27): the latest probe decides ok or failing; a vendor with no
 * probe row is "not monitored" ([ADM A31]: PostHog and Cloudflare at launch). The 24-hour ok rate
 * is rounded to four places and null without checks.
 */
export const vendorHealth = (
  latest: { checked_at: Date | string; ok: boolean; latency_ms: number | null } | null,
  day: { checks: number; ok: number },
): VendorHealth => ({
  status: latest ? (latest.ok ? 'ok' : 'failing') : 'not_monitored',
  last_checked_at: latest ? new Date(latest.checked_at).toISOString() : null,
  latency_ms: latest?.latency_ms ?? null,
  checks_24h: day.checks,
  ok_rate_24h: day.checks > 0 ? Math.round((day.ok / day.checks) * 10_000) / 10_000 : null,
});

/** The longest error text a job run shows; the rest of pg-boss's output stays in the queue. */
export const RUN_ERROR_MAX = 500;

/**
 * A run's error for the Jobs page: the `message` pg-boss stored for a failed job, cut to
 * RUN_ERROR_MAX, never the stack or the job's data. Null for any other state.
 */
export const runError = (state: string, output: unknown): string | null => {
  if (state !== 'failed' || output === null || typeof output !== 'object') return null;
  const message = (output as { message?: unknown }).message;
  return typeof message === 'string' ? message.slice(0, RUN_ERROR_MAX) : null;
};

/** Whole milliseconds between start and end, or null while either is missing. */
export const durationMs = (started: unknown, completed: unknown): number | null =>
  started && completed
    ? Math.max(
        0,
        new Date(completed as string | Date).getTime() -
          new Date(started as string | Date).getTime(),
      )
    : null;

/**
 * Rule 17: why a job cannot be run or retried on demand, or null when it can. The CHECK on
 * `worker_jobs` already forbids run-now on a destructive job; this checks both again, as the
 * worker's runNow() does.
 */
export const runRefusal = (job: {
  run_now_allowed: boolean;
  is_destructive: boolean;
  is_active: boolean;
}): string | null => {
  if (job.is_destructive) return 'a destructive job is never run on demand';
  if (!job.run_now_allowed) return 'this job cannot be run on demand';
  if (!job.is_active) return 'this job is not active';
  return null;
};
