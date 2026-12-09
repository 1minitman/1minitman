import { parseVersion } from './flags';

/**
 * The rules the admin config endpoints check before anything is written (MOD-02-API-05; plan
 * rules 4–11; GAP-MOD02-18 to GAP-MOD02-22, TRX-133). Pure: the database facts come in as rows.
 */

export type ValueType = 'int' | 'number' | 'bool' | 'string' | 'json';

/** A field error for the value, or null when the value fits its key (rule 4). */
export const remoteValueProblem = (
  row: { value_type: string; min_value: unknown; max_value: unknown },
  value: unknown,
): string | null => {
  // JSON null is "not set" (rule 2): a key can be cleared to its client default.
  if (value === null) return null;
  switch (row.value_type as ValueType) {
    case 'int':
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'Expected a whole number';
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Expected a number';
      break;
    case 'bool':
      return typeof value === 'boolean' ? null : 'Expected true or false';
    case 'string':
      return typeof value === 'string' ? null : 'Expected text';
    case 'json':
      return typeof value === 'object' ? null : 'Expected an object or a list';
    default:
      return 'The key has an unknown value type';
  }
  const min = row.min_value === null ? null : Number(row.min_value);
  const max = row.max_value === null ? null : Number(row.max_value);
  if (min !== null && value < min) return `At least ${min}`;
  if (max !== null && value > max) return `At most ${max}`;
  return null;
};

/** Compares two `x.y.z` versions: negative, zero or positive. */
export const compareVersions = (a: string, b: string): number => {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error(`not a version: ${a} / ${b}`);
  for (let i = 0; i < 3; i += 1) {
    const order = (left[i] ?? 0) - (right[i] ?? 0);
    if (order !== 0) return order;
  }
  return 0;
};

/** Rule 11: the window is in force now (for some platform). */
export const isWindowInForce = (
  window: { starts_at: Date; ends_at: Date | null; cancelled_at: Date | null },
  now: Date,
): boolean =>
  window.cancelled_at === null &&
  window.starts_at.getTime() <= now.getTime() &&
  (window.ends_at === null || window.ends_at.getTime() > now.getTime());

/** How a flag PATCH is handled: at once (a kill, rule 7), or through approval (GAP-MOD02-18). */
export const flagPatchKind = (
  flag: { is_kill_switch: boolean; enabled: boolean },
  changes: Record<string, unknown>,
): 'kill' | 'approval' => {
  const fields = Object.keys(changes);
  return flag.is_kill_switch &&
    flag.enabled &&
    fields.length === 1 &&
    fields[0] === 'enabled' &&
    changes.enabled === false
    ? 'kill'
    : 'approval';
};

/** GAP-MOD02-20: the devices counted, seen within this many days. */
export const PREVIEW_WINDOW_DAYS = 30;

export interface VersionPreview {
  devices: number;
  below_min_supported: number;
  below_latest: number;
  share_below_min_supported: number | null;
  share_below_latest: number | null;
}

/**
 * The devices a version pair would leave behind, from the count of devices per reported app
 * version. A version that is not `x.y.z` is not compared: it counts as a device only.
 */
export const versionPreview = (
  counts: readonly { app_version: string | null; devices: number }[],
  minSupported: string,
  latest: string,
): VersionPreview => {
  let devices = 0;
  let belowMin = 0;
  let belowLatest = 0;
  for (const { app_version: version, devices: n } of counts) {
    devices += n;
    if (version === null || !parseVersion(version)) continue;
    if (compareVersions(version, minSupported) < 0) belowMin += n;
    if (compareVersions(version, latest) < 0) belowLatest += n;
  }
  const share = (n: number) => (devices === 0 ? null : Math.round((n / devices) * 10000) / 10000);
  return {
    devices,
    below_min_supported: belowMin,
    below_latest: belowLatest,
    share_below_min_supported: share(belowMin),
    share_below_latest: share(belowLatest),
  };
};

/** A cursor over a fixed sort: the sort values of the last row served, and the list's name. */
export class BadCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadCursorError';
  }
}

export const encodeCursor = (list: string, values: readonly (string | number)[]): string =>
  Buffer.from(JSON.stringify({ l: list, v: values })).toString('base64url');

export const decodeCursor = (list: string, size: number, cursor: string): (string | number)[] => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (
      parsed.l === list &&
      Array.isArray(parsed.v) &&
      parsed.v.length === size &&
      parsed.v.every((value) => typeof value === 'string' || typeof value === 'number')
    ) {
      return parsed.v as (string | number)[];
    }
  } catch {
    // Refused below.
  }
  throw new BadCursorError();
};
