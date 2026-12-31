import type { Scope } from '../../admin-access';
import { inetOrNull } from '../../../platform/inet';

// A17 risk views and device bans as rules without a database (MOD-09-API-09b, P-0499; plan §4.1
// A17 rows, rules 31 and 33; [ADM A17]; TRX-289): who sees which rows, the version a related-
// account review writes against, and the cursors of the two lists whose key is not a uuid.

export const CASES_READ = 'cases.read';
export const CASES_CLAIM = 'cases.claim';
export const NETWORK_READ = 'network.read';
export const USERS_BAN = 'users.ban';

/** The approval verbs of a device ban and its lifting (GAP-MOD09-06, TRX-026). */
export const DEVICE_BAN_ACTION = 'risk.device.ban';
export const DEVICE_UNBAN_ACTION = 'risk.device.unban';
/** `admin_approvals.target_type` and the audit target of a device. */
export const DEVICE_TARGET = 'risk_device';

/** `gold.new_account_abroad_ds_7d`, seeded 2; any value but a whole number 0–1000 reads as 2. */
export const newGoldAbroadLimit = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : 2;

/**
 * The countries a risk view may count for this admin. A global scope counts every country, or
 * only the one asked for; country scopes count their own countries, narrowed to the one asked for
 * (another country gives nothing). Queue, own and city scopes are case scopes and give no rows here.
 */
export type CountryFilter = { all: true } | { all: false; countries: string[] };

export const countryFilter = (scopes: readonly Scope[], asked?: string): CountryFilter => {
  if (scopes.some((scope) => scope.kind === 'global')) {
    return asked ? { all: false, countries: [asked] } : { all: true };
  }
  const own = [
    ...new Set(
      scopes
        .filter((scope) => scope.kind === 'country' && scope.value)
        .map((scope) => scope.value as string),
    ),
  ].sort();
  return { all: false, countries: asked ? own.filter((country) => country === asked) : own };
};

/** A member's rows are visible when their country is one the admin may count. */
export const memberVisible = (filter: CountryFilter, country: string | null): boolean =>
  filter.all || (country !== null && filter.countries.includes(country));

/** Unblocks over blocks in the window, 0 to 1; no blocks reads as 0. */
export const unblockRate = (blocks: number, unblocks: number): number =>
  blocks <= 0 ? 0 : Math.min(1, Math.max(0, unblocks / blocks));

/**
 * The version a related-account review is made against: the link's `reviewed_at`, or
 * `unreviewed` before the first review (the contract's `If-Match`).
 */
export const linkVersion = (reviewedAt: string | null): string => reviewedAt ?? 'unreviewed';

/** `sha256_hash`: 64 lower-case hex characters. */
const HASH = /^[0-9a-f]{64}$/;
const NUMBER = /^-?\d{1,6}(\.\d{1,12})?$/;

/** The key of one sort of a non-uuid list: a numeric score, or a timestamp. */
export type RiskSortKind = 'numeric' | 'timestamp';

export interface RiskCursor {
  sort: string;
  key: string;
  id: string;
}

const fromBase64 = (value: string): unknown => {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

/**
 * The cursor of a list keyed by a device hash or an IP address, which the shared keyset codec
 * (uuid and bigint ids only) cannot carry: the list, the sort, the sort key and the id, checked on
 * the way in so a cast in SQL can never fail. Anything else is null (a 422 on `cursor`).
 */
export const riskCursor = (list: string, idKind: 'hash' | 'ip') => ({
  encode: (cursor: RiskCursor): string =>
    Buffer.from(JSON.stringify({ l: list, s: cursor.sort, k: cursor.key, i: cursor.id })).toString(
      'base64url',
    ),
  decode: (value: string, sort: string, kind: RiskSortKind): RiskCursor | null => {
    const raw = fromBase64(value);
    if (!raw || typeof raw !== 'object') return null;
    const { l, s, k, i } = raw as Record<string, unknown>;
    if (l !== list || s !== sort || typeof k !== 'string' || typeof i !== 'string') return null;
    if (kind === 'numeric' ? !NUMBER.test(k) : Number.isNaN(Date.parse(k))) return null;
    // P-1355: an address id as `inet` takes it (a client can send any cursor).
    if (idKind === 'hash' ? !HASH.test(i) : inetOrNull(i) === null) return null;
    return { sort: s, key: k, id: i };
  },
});
