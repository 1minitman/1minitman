import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { meQuery } from './session';

/** The zone's short name ("WAT"), as the console shows it; the zone itself when it has none. */
export const zoneLabel = (zone: string, at: Date = new Date()) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value ?? zone;

/** The browser's own zone. */
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * P-1348 (TRX-1123; GAP-MOD00-05; [ADM A01]): the zone the console's date ranges use: the admin
 * setting `admin.display_timezone` (`GET /me` `settings.display_timezone`, WAT by default) when it
 * is set and the browser knows it, else the browser's own zone. The date formatters follow the
 * same zone through `console-zone.ts` (P-1349).
 */
export const displayZone = (
  setting: string | null | undefined,
  fallback: () => string = browserZone,
) => {
  let zone = fallback();
  if (setting) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: setting });
      zone = setting;
    } catch {
      // A zone this browser does not know: keep the browser's.
    }
  }
  return { zone, label: zoneLabel(zone) };
};

/** `displayZone` for the signed-in admin, following `GET /me`. */
export const useDisplayZone = () => {
  const setting = useQuery(meQuery).data?.settings.display_timezone;
  return useMemo(() => displayZone(setting), [setting]);
};
