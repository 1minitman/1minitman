// A24's tuning screen groups (MOD-07-ADM-01, P-0892), shared by the console and the API's test
// against the seeded `remote_config`.

/**
 * The groups of the A24 tuning screen ([ADM A24] tuning table; P-0892, coordinator 24 Dec 2026),
 * in A24's order: each shows the keys of its `remote_config.group_key` values, and the single keys
 * A24 places there although their `group_key` is another (`keys`). A `group_key` and a key belong
 * to at most one group; every other key is shown under `other`, so the screen lists every key
 * exactly once (A24 checklist item 1).
 */
export const A24_TUNING_GROUPS = [
  { id: 'discovery', groupKeys: ['discovery'], keys: [] },
  { id: 'intro', groupKeys: ['intro'], keys: [] },
  { id: 'presence', groupKeys: ['presence', 'nickname', 'prompts'], keys: [] },
  { id: 'safety', groupKeys: ['safety'], keys: [] },
  { id: 'gold', groupKeys: ['gold'], keys: [] },
  { id: 'groups', groupKeys: ['groups'], keys: [] },
  // A24's "Billing timers" lists `export.link_valid_days`, seeded under `privacy`.
  { id: 'billing', groupKeys: ['billing'], keys: ['export.link_valid_days'] },
  { id: 'verification', groupKeys: ['verification'], keys: [] },
  { id: 'auth', groupKeys: ['auth', 'otp'], keys: [] },
  { id: 'notifications', groupKeys: ['notifications'], keys: [] },
] as const satisfies readonly {
  id: string;
  groupKeys: readonly string[];
  keys: readonly string[];
}[];

export type A24TuningGroupId = (typeof A24_TUNING_GROUPS)[number]['id'] | 'other';

/** The A24 group a key is shown in: by the key itself, else by its `group_key`, else `other`. */
export const a24TuningGroupOf = (row: {
  key: string;
  group_key: string | null;
}): A24TuningGroupId =>
  A24_TUNING_GROUPS.find((group) => (group.keys as readonly string[]).includes(row.key))?.id ??
  A24_TUNING_GROUPS.find((group) =>
    (group.groupKeys as readonly string[]).includes(row.group_key ?? ''),
  )?.id ??
  'other';
