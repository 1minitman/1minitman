import type { AdminRateLimitPatchSchema, AdminRateLimitSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31f rate limits (MOD-02-ADM-02a): pure helpers. A policy's limit, window and lockout
// change through a request a second admin approves (GAP-MOD02-26), and so does what happens when
// the limiter cannot answer (`fail_closed`, P-1056); key, scope, method and the routes it covers
// stay fixed. The on-off switch stays read-only until a board shows it
// (GAP-MOD02-65), and hit counts are MOD-17's (GAP-MOD02-63).

export type RateLimit = z.infer<typeof AdminRateLimitSchema>;
export type RateLimitPatch = z.input<typeof AdminRateLimitPatchSchema>;
export type Scope = RateLimit['scope'];
export type Algorithm = RateLimit['algorithm'];

/** The contract's bounds (`AdminRateLimitPatchSchema`). */
export const RATE_LIMIT_BOUNDS = {
  maxRequests: 1_000_000,
  seconds: 31_536_000,
} as const;

const SCOPE_LABEL: Record<Scope, MessageKey> = {
  ip: 'admin.rate_limits.scope_ip',
  device: 'admin.rate_limits.scope_device',
  account: 'admin.rate_limits.scope_account',
  phone: 'admin.rate_limits.scope_phone',
  email: 'admin.rate_limits.scope_email',
  account_ip: 'admin.rate_limits.scope_account_ip',
  // P-1049 (TRX-825): the paid sends' country and total caps.
  country: 'admin.rate_limits.scope_country',
  global: 'admin.rate_limits.scope_global',
};
const ALGORITHM_LABEL: Record<Algorithm, MessageKey> = {
  sliding_window: 'admin.rate_limits.method_sliding_window',
  token_bucket: 'admin.rate_limits.method_token_bucket',
  fixed_window: 'admin.rate_limits.method_fixed_window',
};

export const scopeLabel = (scope: Scope) => t(SCOPE_LABEL[scope]);
export const algorithmLabel = (algorithm: Algorithm) => t(ALGORITHM_LABEL[algorithm]);

const count = (value: number) => value.toLocaleString('en-US');

/** A whole number of days, hours or minutes, else seconds. */
const unitOf = (seconds: number) => {
  if (seconds % 86_400 === 0) return { unit: 'day', n: seconds / 86_400 } as const;
  if (seconds % 3_600 === 0) return { unit: 'hour', n: seconds / 3_600 } as const;
  if (seconds % 60 === 0) return { unit: 'minute', n: seconds / 60 } as const;
  return { unit: 'second', n: seconds } as const;
};

/** A length of time: "30 min", "2 h", "1 d", "45 s" (lockouts and the editor's hints). */
export const durationText = (seconds: number): string => {
  const { unit, n } = unitOf(seconds);
  const key: Record<typeof unit, MessageKey> = {
    day: 'admin.rate_limits.duration_days',
    hour: 'admin.rate_limits.duration_hours',
    minute: 'admin.rate_limits.duration_minutes',
    second: 'admin.rate_limits.duration_seconds',
  };
  return t(key[unit], { n: count(n) });
};

/**
 * The limit in words (GAP-MOD02-66): "4 an hour", "3 per 10 min", "1,000 a day"; a window that is
 * no whole minute is "N per S s".
 */
export const limitText = (maxRequests: number, windowSeconds: number): string => {
  const { unit, n } = unitOf(windowSeconds);
  const max = count(maxRequests);
  if (n === 1 && unit !== 'second') {
    const single: Record<Exclude<typeof unit, 'second'>, MessageKey> = {
      day: 'admin.rate_limits.limit_a_day',
      hour: 'admin.rate_limits.limit_an_hour',
      minute: 'admin.rate_limits.limit_a_minute',
    };
    return t(single[unit], { max });
  }
  return t('admin.rate_limits.limit_per', { max, window: durationText(windowSeconds) });
};

export const lockoutText = (seconds: number | null) =>
  seconds === null ? t('admin.rate_limits.lockout_none') : durationText(seconds);

/** What happens to a request when the limiter is down (P-1056): refused, or let through. */
export const ifDownText = (failClosed: boolean) =>
  t(failClosed ? 'admin.rate_limits.if_down_refuse' : 'admin.rate_limits.if_down_allow');

// ---- The editor ------------------------------------------------------------------------------

export type RateLimitField =
  'max_requests' | 'window_seconds' | 'lockout_seconds' | 'fail_closed' | 'reason';
export interface RateLimitDraft {
  max_requests: string;
  window_seconds: string;
  lockout_seconds: string;
  fail_closed: boolean;
  reason: string;
}

export const rateLimitDraft = (row: RateLimit): RateLimitDraft => ({
  max_requests: String(row.max_requests),
  window_seconds: String(row.window_seconds),
  lockout_seconds: row.lockout_seconds === null ? '' : String(row.lockout_seconds),
  fail_closed: row.fail_closed,
  reason: '',
});

/** A whole number from 1 to `max`, or null. */
const whole = (text: string, max: number): number | null => {
  const trimmed = text.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= max ? value : null;
};

/** What the draft would send, field by field: a number, or null for "no lockout". */
export const draftValues = (draft: RateLimitDraft) => ({
  max_requests: whole(draft.max_requests, RATE_LIMIT_BOUNDS.maxRequests),
  window_seconds: whole(draft.window_seconds, RATE_LIMIT_BOUNDS.seconds),
  lockout_seconds:
    draft.lockout_seconds.trim() === ''
      ? null
      : whole(draft.lockout_seconds, RATE_LIMIT_BOUNDS.seconds),
});

/** The editor's hint under a field: "Now 3", "15 min (now 10 min)", "30 min, unchanged". */
export const secondsHint = (text: string, now: number | null): string => {
  const value = text.trim() === '' ? null : whole(text, RATE_LIMIT_BOUNDS.seconds);
  if (text.trim() !== '' && value === null) return '';
  const shown = lockoutText(value);
  return value === now
    ? t('admin.rate_limits.hint_unchanged', { value: shown })
    : t('admin.rate_limits.hint_changed', { value: shown, now: lockoutText(now) });
};

type Settings = Pick<
  RateLimit,
  'max_requests' | 'window_seconds' | 'lockout_seconds' | 'fail_closed'
>;

/** The fields to send: only what changed. Empty when nothing did. */
export const rateLimitChanges = (row: RateLimit, draft: RateLimitDraft) => {
  const values = draftValues(draft);
  const changes: Partial<Settings> = {};
  if (values.max_requests !== null && values.max_requests !== row.max_requests) {
    changes.max_requests = values.max_requests;
  }
  if (values.window_seconds !== null && values.window_seconds !== row.window_seconds) {
    changes.window_seconds = values.window_seconds;
  }
  const lockoutValid = draft.lockout_seconds.trim() === '' || values.lockout_seconds !== null;
  if (lockoutValid && values.lockout_seconds !== row.lockout_seconds) {
    changes.lockout_seconds = values.lockout_seconds;
  }
  if (draft.fail_closed !== row.fail_closed) changes.fail_closed = draft.fail_closed;
  return changes;
};

export const rateLimitErrors = (
  row: RateLimit,
  draft: RateLimitDraft,
): { field: RateLimitField; message: MessageKey }[] => {
  const values = draftValues(draft);
  const errors: { field: RateLimitField; message: MessageKey }[] = [];
  if (values.max_requests === null) {
    errors.push({ field: 'max_requests', message: 'admin.rate_limits.error_max_requests' });
  }
  if (values.window_seconds === null) {
    errors.push({ field: 'window_seconds', message: 'admin.rate_limits.error_seconds' });
  }
  if (draft.lockout_seconds.trim() !== '' && values.lockout_seconds === null) {
    errors.push({ field: 'lockout_seconds', message: 'admin.rate_limits.error_seconds' });
  }
  const reason = draft.reason.trim().length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.rate_limits.error_reason' });
  }
  if (errors.length === 0 && Object.keys(rateLimitChanges(row, draft)).length === 0) {
    errors.push({ field: 'max_requests', message: 'admin.rate_limits.error_unchanged' });
  }
  return errors;
};

export const rateLimitBody = (row: RateLimit, draft: RateLimitDraft): RateLimitPatch => ({
  ...rateLimitChanges(row, draft),
  reason: draft.reason.trim(),
});

/** The settings of one side of a request's payload; anything else, or a wrong type, is dropped. */
const settingsOf = (side: unknown): Partial<Settings> => {
  if (typeof side !== 'object' || side === null) return {};
  const record = side as Record<string, unknown>;
  const out: Partial<Settings> = {};
  if (typeof record.max_requests === 'number') out.max_requests = record.max_requests;
  if (typeof record.window_seconds === 'number') out.window_seconds = record.window_seconds;
  if (typeof record.lockout_seconds === 'number' || record.lockout_seconds === null) {
    out.lockout_seconds = record.lockout_seconds;
  }
  if (typeof record.fail_closed === 'boolean') out.fail_closed = record.fail_closed;
  return out;
};

/**
 * A waiting request's change in words, as the board's notice: "3 per 10 min to 3 per 15 min".
 * The payload (`{before, after}`) holds only the fields that change; the rest come from the row.
 */
export const requestChangeText = (row: Settings, payload: unknown): string => {
  const sides = (payload ?? {}) as { before?: unknown; after?: unknown };
  const before = { ...row, ...settingsOf(sides.before) };
  const after = { ...row, ...settingsOf(sides.after) };
  const parts: string[] = [];
  const from = limitText(before.max_requests, before.window_seconds);
  const to = limitText(after.max_requests, after.window_seconds);
  if (from !== to) parts.push(t('admin.rate_limits.change', { from, to }));
  if (before.lockout_seconds !== after.lockout_seconds) {
    parts.push(
      t('admin.rate_limits.change_lockout', {
        from: lockoutText(before.lockout_seconds),
        to: lockoutText(after.lockout_seconds),
      }),
    );
  }
  if (before.fail_closed !== after.fail_closed) {
    parts.push(
      t('admin.rate_limits.change_if_down', {
        from: ifDownText(before.fail_closed),
        to: ifDownText(after.fail_closed),
      }),
    );
  }
  return parts.join(' · ');
};
