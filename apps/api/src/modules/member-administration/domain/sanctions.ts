import type { AccountStatus, RestrictionKind } from './standing';

// MOD-05-API-05 (P-0401, TRX-214): restrict, suspend and lift as rules (plan §4.3 rules 9–12, 15).
// Pure: no clock, database or framework; the store passes `now` in.

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** `safety.sanction_durations` (migration 0055) as seeded; the store falls back to it. */
export const DEFAULT_SANCTION_DURATIONS = {
  restrict_hours: [24, 168, 720],
  suspend_days: [7, 30],
} as const;

export interface SanctionDurations {
  restrictHours: readonly number[];
  suspendDays: readonly number[];
}

const positiveInts = (value: unknown): number[] | null =>
  Array.isArray(value) && value.every((n) => Number.isInteger(n) && (n as number) > 0)
    ? (value as number[])
    : null;

/** The remote-config value read as durations; a malformed part falls back to the seed. */
export const parseSanctionDurations = (value: unknown): SanctionDurations => {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    restrictHours: positiveInts(record.restrict_hours) ?? DEFAULT_SANCTION_DURATIONS.restrict_hours,
    suspendDays: positiveInts(record.suspend_days) ?? DEFAULT_SANCTION_DURATIONS.suspend_days,
  };
};

export type DurationRefusal = { path: string; message: string };

/**
 * A restriction's end (rule 9): one of the offered hours, a custom end in the future, or none.
 */
export const restrictionEnd = (
  input: { durationHours?: number; endsAt?: string },
  durations: SanctionDurations,
  now: Date,
): Date | null | DurationRefusal => {
  if (input.durationHours !== undefined) {
    if (!durations.restrictHours.includes(input.durationHours)) {
      return { path: 'duration_hours', message: 'Not one of the offered durations' };
    }
    return new Date(now.getTime() + input.durationHours * HOUR_MS);
  }
  if (input.endsAt !== undefined) {
    const end = new Date(input.endsAt);
    if (end.getTime() <= now.getTime())
      return { path: 'ends_at', message: 'Must be in the future' };
    return end;
  }
  return null;
};

/**
 * A suspension's end (rule 11): one of the offered days, or none only under a `permanent_*`
 * reason (the table's CHECK, said in words first).
 */
export const suspensionEnd = (
  input: { days?: number; reasonCode: string },
  durations: SanctionDurations,
  now: Date,
): Date | null | DurationRefusal => {
  if (input.days === undefined) {
    return input.reasonCode.startsWith('permanent')
      ? null
      : { path: 'days', message: 'A suspension with no end needs a permanent reason' };
  }
  if (!durations.suspendDays.includes(input.days)) {
    return { path: 'days', message: 'Not one of the offered durations' };
  }
  return new Date(now.getTime() + input.days * DAY_MS);
};

export const isRefusal = (value: Date | null | DurationRefusal): value is DurationRefusal =>
  value !== null && !(value instanceof Date);

/** The statuses a sanction change may set or replace; others (onboarding, deletion) stay. */
const SANCTIONABLE: ReadonlySet<AccountStatus> = new Set(['active', 'restricted', 'suspended']);

const STATUS_OF: Record<RestrictionKind, AccountStatus> = {
  banned: 'banned',
  suspended: 'suspended',
  restricted: 'restricted',
};
const SEVERITY: Record<RestrictionKind, number> = { banned: 3, suspended: 2, restricted: 1 };

/**
 * `users.status` from the live sanctions (rules 9–12, 14): the most severe kind, else `active`. A
 * status outside active, restricted and suspended (onboarding, deletion pending, banned, deleted)
 * is never changed by it, except `banned` when the caller is the unban path (`liftingBan`, rule
 * 14, after its approval): a ban is lifted only there.
 */
export const recomputedStatus = (
  current: AccountStatus,
  liveKinds: readonly RestrictionKind[],
  options: { liftingBan?: boolean } = {},
): AccountStatus => {
  const liftable =
    SANCTIONABLE.has(current) || (options.liftingBan === true && current === 'banned');
  if (!liftable) return current;
  const worst = [...liveKinds].sort((a, b) => SEVERITY[b] - SEVERITY[a])[0];
  return worst ? STATUS_OF[worst] : 'active';
};
