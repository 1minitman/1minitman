/**
 * P-1349 (TRX-1124; GAP-MOD00-05; [ADM A01]): the zone every console date is shown in, set from
 * `GET /me` (`settings.display_timezone`) when it arrives, so dates render in it from the first
 * screen that has the admin. Undefined until then, or when the setting is unset or unknown to this
 * browser: dates then use the browser's own zone, as before.
 */
let current: string | undefined;

/** A zone this browser can format in, else undefined. */
export const knownZone = (zone: string | null | undefined): string | undefined => {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
};

/** Sets the console zone from the admin setting (undefined: the browser's zone). */
export const setConsoleZone = (zone: string | null | undefined) => {
  current = knownZone(zone);
};

/** The console zone, or undefined for the browser's own. */
export const consoleZone = () => current;

/** `{ timeZone }` for an `Intl.DateTimeFormat` option list, or nothing for the browser's zone. */
export const zoneOption = (): { timeZone?: string } => (current ? { timeZone: current } : {});
