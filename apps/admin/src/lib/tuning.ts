import { A24_TUNING_GROUPS, a24TuningGroupOf, type A24TuningGroupId } from '@1minitman/contracts';
import type { RemoteKey } from './remote-config';

// A24's tuning screen (MOD-07-ADM-01, P-0892; [ADM A24] tuning table): the remote-config keys in
// A24's groups, in A24's order, every key once (the grouping is the shared contracts constant;
// anything no group names is under "Other"). Values are changed with A31's editor (shared), so the
// rules of a change are A31's: the value only, typed and in range, approved by a second admin.

export interface TuningSearch {
  key?: string;
}

const KEY = /^[a-z0-9_.]{2,80}$/;

/** The URL keeps a well-formed key only. */
export const tuningSearch = (raw: Record<string, unknown>): TuningSearch =>
  typeof raw.key === 'string' && KEY.test(raw.key) ? { key: raw.key } : {};

export interface TuningSection {
  id: A24TuningGroupId;
  rows: RemoteKey[];
}

/** The sections in A24's order, then "Other"; each key once, A to Z within its section. */
export const tuningSections = (rows: readonly RemoteKey[]): TuningSection[] => {
  const ids: A24TuningGroupId[] = [...A24_TUNING_GROUPS.map((group) => group.id), 'other'];
  const sections = new Map<A24TuningGroupId, RemoteKey[]>(ids.map((id) => [id, []]));
  for (const row of rows) sections.get(a24TuningGroupOf(row))!.push(row);
  return ids
    .map((id) => ({
      id,
      rows: [...sections.get(id)!].sort((a, b) => a.key.localeCompare(b.key)),
    }))
    .filter((section) => section.rows.length > 0);
};

/**
 * Keys shown greyed: the Gold carrier check is deferred until after launch (OD-06), so these
 * values have no effect yet ([ADM A24] Gold row).
 */
export const INACTIVE_AT_LAUNCH: ReadonlySet<string> = new Set([
  'gold.carrier_recheck_days',
  'gold.sim_swap_hold_hours',
]);

/** The daily caps' impact, in the reviewer's words, for a value ([ADM A24] edit form). */
export const IMPACT_KEYS = {
  'discovery.daily_cap.basic': 'admin.remote.tuning_impact_basic',
  'discovery.daily_cap.verified_free': 'admin.remote.tuning_impact_verified_free',
} as const;

export const impactKeyOf = (key: string) =>
  (IMPACT_KEYS as Record<string, (typeof IMPACT_KEYS)[keyof typeof IMPACT_KEYS]>)[key];
