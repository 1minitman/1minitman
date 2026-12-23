import { REMOTE_CONFIG_KEYS } from '@1minitman/db';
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

/** A config key holding a URL (P-0902, TRX-677): a segment of its name ends in `_url`. */
export const URL_KEY = /(^|\.)[a-z0-9_]*_url(\.|$)/;

/** The longest URL a `*_url` key takes. */
export const URL_VALUE_MAX = 2048;

/**
 * P-0902 (TRX-677): a write to a `*_url` key holds an https URL with a host and no user or
 * password, at most 2048 characters; or `null` (rule 2: not set); or `""` for a key the
 * migrations seed with `""`, its documented "none" (`seededEmpty` in the generated registry, as
 * `email.logo_url`). Null for every other key. Any https host is taken (per-key hosts:
 * GAP-MOD02-150).
 */
export const urlValueProblem = (
  key: string,
  value: unknown,
  spec: { seededEmpty?: true } | undefined,
): string | null => {
  if (!URL_KEY.test(key) || value === null) return null;
  if (value === '' && spec?.seededEmpty) return null;
  const problem = 'An https URL (https://host/...)';
  if (typeof value !== 'string' || value.length > URL_VALUE_MAX) return problem;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return problem;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return problem;
  return null;
};

/** The generated registry's entry for a key (the migrations' seed); undefined for a key it lacks. */
export const registrySpec = (key: string): { seededEmpty?: true } | undefined =>
  (REMOTE_CONFIG_KEYS as Record<string, { seededEmpty?: true }>)[key];

/** The `admin.*` keys MOD-01 rule 46 checks beyond their range. */
export const ADMIN_RULE46_KEYS = [
  'admin.trusted_device_required_roles',
  'admin.allowed_email_domains',
  'admin.session_idle_minutes',
  'admin.session_idle_warning_minutes',
] as const;

/** What rule 46 compares a value with: the role keys and the other idle setting, as stored. */
export interface AdminRuleFacts {
  roleKeys: ReadonlySet<string>;
  idleMinutes: unknown;
  idleWarningMinutes: unknown;
}

/** A host name of at least two labels: letters, digits and inner hyphens, 63 per label. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const nonEmptyStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string');

/**
 * MOD-01 rule 46 (MOD-02-API-05-followup-rule46): a write to an `admin.*` key is checked beyond
 * its range. `admin.trusted_device_required_roles` is a non-empty list of existing role keys;
 * `admin.allowed_email_domains` is a non-empty list of domain names; the idle warning stays below
 * the idle timeout, whichever of the two is written. None of these keys may be cleared (`null`).
 * Null for every other key.
 */
export const adminRuleProblem = (
  key: string,
  value: unknown,
  facts: AdminRuleFacts,
): string | null => {
  const rule = 'MOD-01 rule 46';
  switch (key) {
    case 'admin.trusted_device_required_roles': {
      if (!nonEmptyStrings(value)) return `${rule}: a non-empty list of role keys`;
      const unknown = value.filter((role) => !facts.roleKeys.has(role));
      return unknown.length > 0 ? `${rule}: no such role: ${unknown.join(', ')}` : null;
    }
    case 'admin.allowed_email_domains': {
      if (!nonEmptyStrings(value)) return `${rule}: a non-empty list of domain names`;
      const bad = value.filter((domain) => !DOMAIN.test(domain));
      return bad.length > 0 ? `${rule}: not a domain name: ${bad.join(', ')}` : null;
    }
    case 'admin.session_idle_minutes':
      if (value === null) return `${rule}: the idle timeout cannot be cleared`;
      return typeof facts.idleWarningMinutes === 'number' &&
        typeof value === 'number' &&
        facts.idleWarningMinutes >= value
        ? `${rule}: must stay above the idle warning (${facts.idleWarningMinutes} minutes)`
        : null;
    case 'admin.session_idle_warning_minutes':
      if (value === null) return `${rule}: the idle warning cannot be cleared`;
      return typeof facts.idleMinutes === 'number' &&
        typeof value === 'number' &&
        value >= facts.idleMinutes
        ? `${rule}: must stay below the idle timeout (${facts.idleMinutes} minutes)`
        : null;
    default:
      return null;
  }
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
