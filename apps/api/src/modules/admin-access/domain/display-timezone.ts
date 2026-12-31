/**
 * P-1348 (TRX-1123; GAP-MOD00-05; [ADM A01]): `admin.display_timezone`, the time zone of dates in
 * the admin console. Answered only when it is an IANA zone the runtime knows (`Africa/Lagos`, or
 * `UTC`); anything else (unset, not a string, a name the runtime rejects) is null, and the console
 * keeps the browser's zone.
 */
export const displayTimeZoneOf = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return null;
  if (!(value.includes('/') || value === 'UTC')) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return null;
  }
};
