import { parseVersion, type Platform } from './flags';

// The parts of `GET /v1/config` that are rules rather than reads (MOD-02 plan rules 9–11;
// TRX-035, TRX-132).

export type UpdateState = 'none' | 'recommended' | 'required' | 'os_unsupported';

/** The `app_versions` row in effect for a platform: the newest with `effective_at ≤ now()`. */
export interface AppVersionRow {
  minSupported: string;
  latest: string;
  storeUrl: string;
  downloadMb: number | null;
  minOsVersion: string | null;
  releaseNotesKey: string | null;
  runtimeVersion: string | null;
}

export type MaintenanceKind =
  'required_update' | 'recommended_update' | 'maintenance' | 'offline_banner';

export interface MaintenanceWindowRow {
  kind: MaintenanceKind;
  platforms: readonly Platform[];
  startsAt: Date;
  endsAt: Date | null;
  cancelledAt: Date | null;
  readOnly: boolean;
  messageKey: string;
  statusPageUrl: string | null;
}

const compare = (a: readonly number[], b: readonly number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/** `17.4` or `34` as numbers; a missing part counts as 0. Null when it is not that form. */
export const parseOsVersion = (text: string): number[] | null =>
  /^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$/.test(text) ? text.split('.').map(Number) : null;

/**
 * Below the minimum system version? iOS compares `major.minor` part by part; Android compares the
 * API level (TRX-127). A value of either side that is not in that form says nothing: false, so a
 * bad row never blocks a member.
 */
export const isOsBelow = (
  platform: Platform,
  osVersion: string | undefined,
  minOsVersion: string | null,
): boolean => {
  if (platform === 'web' || osVersion === undefined || minOsVersion === null) return false;
  if (platform === 'android' && (osVersion.includes('.') || minOsVersion.includes('.'))) {
    return false;
  }
  const device = parseOsVersion(osVersion);
  const minimum = parseOsVersion(minOsVersion);
  return device !== null && minimum !== null && compare(device, minimum) < 0;
};

/**
 * Rule 10, with the owner's fourth state (GAP-MOD02-13 (a), TRX-132). Below `min_supported` is
 * `required` and below `latest` is `recommended`, unless the device's system is too old for the
 * build: then a required update becomes `os_unsupported` (it cannot be installed: no Update
 * button) and a recommended one `none` (nothing to offer). No row, a web client, or a row
 * whose versions do not parse is `none`, so a bad row never blocks a member.
 */
export const updateState = (input: {
  platform: Platform;
  version: string;
  osVersion?: string;
  row: AppVersionRow | null;
}): UpdateState => {
  const { platform, row } = input;
  if (platform === 'web' || !row) return 'none';
  const current = parseVersion(input.version);
  const minimum = parseVersion(row.minSupported);
  const latest = parseVersion(row.latest);
  if (!current || !minimum || !latest) return 'none';
  const osTooOld = isOsBelow(platform, input.osVersion, row.minOsVersion);
  if (compare(current, minimum) < 0) return osTooOld ? 'os_unsupported' : 'required';
  if (compare(current, latest) < 0) return osTooOld ? 'none' : 'recommended';
  return 'none';
};

/** Rule 11: started, not ended, not cancelled, and for this platform. */
export const isWindowActive = (window: MaintenanceWindowRow, platform: Platform, now: Date) =>
  window.startsAt.getTime() <= now.getTime() &&
  (window.endsAt === null || window.endsAt.getTime() > now.getTime()) &&
  window.cancelledAt === null &&
  window.platforms.includes(platform);

/**
 * The window the client shows: of the active ones, the one that started last (the most recent
 * announcement). `read_only` is true when any active window is read-only, because rule 12
 * refuses writes for every one of them.
 */
export const activeMaintenance = (
  windows: readonly MaintenanceWindowRow[],
  platform: Platform,
  now: Date,
): (MaintenanceWindowRow & { anyReadOnly: boolean }) | null => {
  const active = windows.filter((window) => isWindowActive(window, platform, now));
  if (active.length === 0) return null;
  const shown = active.reduce((a, b) => (b.startsAt.getTime() > a.startsAt.getTime() ? b : a));
  return { ...shown, anyReadOnly: active.some((window) => window.readOnly) };
};
