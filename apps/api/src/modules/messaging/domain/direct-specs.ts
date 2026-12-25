// Direct Specs and DM requests (MOD-08-API-08, P-0452, TRX-264; MOD-08 rules 12, 13, 16–18).

/** Requests a page holds (H7). */
export const REQUESTS_PAGE_SIZE = 20;
/** P-1007 (TRX-783): the page size is admin-managed, 1..100; the constant is the fallback. */
export const REQUESTS_PAGE_SETTINGS = {
  'dm_request.page_size': { fallback: REQUESTS_PAGE_SIZE, min: 1, max: 100 },
} as const;
/** Gold only: the role's weekly Direct Specs (0 below Gold). */
export const DIRECT_SPECS_ENTITLEMENT = 'direct_specs.per_week';
export const DIRECT_SPECS_UPSELL = 'D15?plan=gold';
/** Accepting a request opens a chat, which needs `chat.full` (rule 8). */
export const CHAT_FULL_ENTITLEMENT = 'chat.full';
export const CHAT_UPSELL = 'D15';
export const SLOTS_ENTITLEMENT = 'chat.open_conversations';
/** The config keys the send and the accept read. */
export const DS_CONFIG = {
  noteMax: 'direct_spec.note_max',
  abroadFirstWeek: 'gold.new_account_abroad_ds_7d',
  expiryDays: 'dm_request.expiry_days',
  fairUseCap: 'chat.gold_new_conversations_daily_soft_cap',
} as const;
/** The seeds, used when a key has no usable value. */
export const DS_DEFAULTS = { noteMax: 200, abroadFirstWeek: 2, expiryDays: 14, fairUseCap: 100 };

/** A whole number at least `min` from a config value, else `fallback`. */
export const intOr = (value: unknown, fallback: number, min = 1): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min ? value : fallback;

/** An entitlement count: a whole number, or null for unlimited (`int_or_unlimited`). */
export const limitOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

/**
 * TRX-001's fair-use notice: past the soft cap of conversations a member opened today (the UTC
 * day, as for the intro skip and decide, coordinator 12 Dec 2026), the opening answer carries the
 * notice; nothing is refused.
 */
export const overFairUse = (openedToday: number, cap: number): boolean => openedToday > cap;
