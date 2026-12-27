import { formattingLocale, type Locale } from '@1minitman/i18n';
import { activeLocale } from './locale';

/**
 * Maintenance and read-only mode on the web app (MOD-02-WEB-03; MOD-02 plan §6, rules 11 and 12,
 * TRX-135, GAP-MOD02-23). The API names the window in `GET /v1/config?platform=web`:
 *
 * - `maintenance` that is not read-only: the whole app pauses behind one page, with no sign-in.
 * - `read_only` (any kind): the app stays usable; writes are refused by the API with 503
 *   `maintenance`, so write controls are disabled with the window's message beside them
 *   (`useReadOnly`). Sign-in, its code steps, refresh and sign-out stay open (GAP-MOD02-23,
 *   TRX-135), so those controls never read it.
 * - `offline_banner`: a banner only.
 * - `required_update` and `recommended_update` are for the apps: no version gate applies to the
 *   web (plan §6). Only their `read_only` flag counts, because the API enforces it for every kind.
 */

export interface MaintenanceWindow {
  kind: 'required_update' | 'recommended_update' | 'maintenance' | 'offline_banner';
  read_only: boolean;
  message_key: string;
  until: string | null;
  status_page_url: string | null;
}

export type Maintenance =
  | { mode: 'none' }
  | {
      mode: 'paused' | 'readOnly' | 'banner';
      messageKey: string;
      until: string | null;
      /** Only an https address is linked. */
      statusUrl: string | null;
    };

const httpsOnly = (url: string | null) => {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

export const maintenanceOf = (window: MaintenanceWindow | null): Maintenance => {
  if (!window) return { mode: 'none' };
  const shown = {
    messageKey: window.message_key,
    until: window.until,
    statusUrl: httpsOnly(window.status_page_url),
  };
  if (window.kind === 'maintenance')
    return { mode: window.read_only ? 'readOnly' : 'paused', ...shown };
  if (window.read_only) return { mode: 'readOnly', ...shown };
  if (window.kind === 'offline_banner') return { mode: 'banner', ...shown };
  return { mode: 'none' };
};

/** True while the app should look again: every mode but none (plan: refetch while shown). */
export const recheckNeeded = (maintenance: Maintenance) => maintenance.mode !== 'none';

/** How often the config is read again while maintenance shows (coordinator, 10 Dec 2026). */
export const RECHECK_MS = 60_000;

/** The host of the status page, for "Status updates at {host}". */
export const statusHost = (url: string) => new URL(url).host;

/**
 * "02:30 WAT": the end of a window in the reader's own time zone, as OB1 shows it, in the
 * formatting locale of the active locale (1MM-STD-17 §6: en-NG names Lagos time "WAT").
 */
export const windowTime = (iso: string, timeZone?: string, locale: Locale = activeLocale()) =>
  new Intl.DateTimeFormat(formattingLocale(locale), {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(iso));
