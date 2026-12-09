// The settings of the sign-in alert rules, read from `remote_config` (migrations 0009 and 0014,
// [ADM A03]). A value that is missing or malformed turns its rule off rather than guessing a
// threshold (rule 3): each reader answers null then, and the caller logs it.

const positiveInt = (value: unknown, max = Number.MAX_SAFE_INTEGER): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max ? value : null;

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** `admin.alerts.repeated_failures`: failures of one admin within the window. */
export const repeatedFailures = (value: unknown) => {
  const v = record(value);
  const count = positiveInt(v?.count, 1000);
  const windowMinutes = positiveInt(v?.window_minutes, 1440);
  return count && windowMinutes ? { count, windowMinutes } : null;
};

/** `admin.alerts.spray`: different e-mails failing from one network within the window. */
export const spray = (value: unknown) => {
  const v = record(value);
  const emails = positiveInt(v?.emails, 1000);
  const windowMinutes = positiveInt(v?.window_minutes, 1440);
  return emails && windowMinutes ? { emails, windowMinutes } : null;
};

/** `admin.alerts.prefix`: the prefix lengths that make one network. */
export const networkPrefix = (value: unknown) => {
  const v = record(value);
  const v4 = positiveInt(v?.v4, 32);
  const v6 = positiveInt(v?.v6, 128);
  return v4 && v6 ? { v4, v6 } : null;
};

/** `admin.alerts.lookback_days`: how far back "seen before" looks. */
export const lookbackDays = (value: unknown) => positiveInt(value, 3660);

/** `admin.security_alert_lock_hours`: the lock after "This wasn't me". */
export const lockHours = (value: unknown) => positiveInt(value, 24 * 366);

const clock = (text: unknown): number | null => {
  if (typeof text !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

const knownZone = (zone: unknown): zone is string => {
  if (typeof zone !== 'string' || zone === '') return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** `admin.alerts.offhours`: `{start, end, tz}`, "HH:MM" local times; the end is excluded. */
export const offHours = (value: unknown) => {
  const v = record(value);
  const start = clock(v?.start);
  const end = clock(v?.end);
  if (start === null || end === null || start === end || !knownZone(v?.tz)) return null;
  return { start, end, zone: v.tz as string };
};

/** The local time of `at` in `zone`, as minutes since midnight and as "HH:MM". */
export const localTime = (at: Date, zone: string) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  return {
    minutes: hour * 60 + minute,
    text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
};

/** Whether `at` falls in the window; a window past midnight (22:00–05:00) wraps. */
export const withinOffHours = (
  at: Date,
  window: { start: number; end: number; zone: string },
): boolean => {
  const { minutes } = localTime(at, window.zone);
  return window.start < window.end
    ? minutes >= window.start && minutes < window.end
    : minutes >= window.start || minutes < window.end;
};
