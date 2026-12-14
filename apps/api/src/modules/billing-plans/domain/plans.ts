import type {
  Plan,
  PlanCode,
  PlanCompareRow,
  PlanList,
  PLAN_PRICE_INTERVALS,
  PLAN_PRICE_PROVIDERS,
  PublicPlanList,
} from '@1minitman/contracts';
import { createHash } from 'node:crypto';

// Plans read (MOD-10-API-01, P-0506; TRX-297): pure shaping of what the store reads. A price is
// shown only when a store can charge it: its store product id is real, never the `TBD:`
// placeholder the baseline seeds (GAP-MOD10-30, ruled for both surfaces).

/** The placeholder prefix of a store product id the owner has not created yet. */
export const PLACEHOLDER_PRODUCT_PREFIX = 'TBD:';

export interface PlanRow {
  code: PlanCode;
  rank: number;
  name_key: string;
  tagline_key: string | null;
  key_perk_keys: string[] | null;
  tier_colour_light: string;
  tier_colour_dark: string;
}

/** A current price row (`v_public_plan_prices` with its store product id), never returned as is. */
export interface PriceRow {
  plan_code: PlanCode;
  provider: (typeof PLAN_PRICE_PROVIDERS)[number];
  provider_product_id: string;
  amount_usd_cents: number;
  currency: string;
  interval: (typeof PLAN_PRICE_INTERVALS)[number];
  trial_days: number;
}

/**
 * The member role whose matrix values stand for Free in the compare table: ACTIVE, the verified
 * free member (owner decision, 14 Dec 2026, relayed by api-coordinator; closes GAP-MOD10-31).
 */
export const FREE_PLAN_ROLE = 'ACTIVE';

/**
 * A compare row and its sources, as the store reads it. The `*_source` columns are the JSON text
 * of the value (`'null'` for the matrix's "unlimited"), or SQL NULL when there is no such value.
 */
export interface CompareRowData {
  key: string;
  label_key: string;
  note_key: string | null;
  free_value_key: string | null;
  premium_value_key: string | null;
  gold_value_key: string | null;
  feature_flag: string | null;
  entitlement_key: string | null;
  remote_config_key: string | null;
  free_source: string | null;
  premium_source: string | null;
  gold_source: string | null;
  config_source: string | null;
}

type CellValue = boolean | number | string | null;

/** A scalar JSON value, else null (an object or array has no place in a cell). */
const scalar = (json: unknown): CellValue =>
  typeof json === 'boolean' || typeof json === 'number' || typeof json === 'string' ? json : null;

/**
 * A cell from a source's JSON text. From the matrix, JSON `null` means unlimited; from remote
 * config it means "not set". SQL NULL (no source row) is no value.
 */
export const cellFrom = (
  copyKey: string | null,
  source: string | null,
  from: 'matrix' | 'config' | null,
): { copy_key: string | null; value: CellValue; unlimited: boolean } => {
  if (source === null || from === null) return { copy_key: copyKey, value: null, unlimited: false };
  const json: unknown = JSON.parse(source);
  if (json === null) return { copy_key: copyKey, value: null, unlimited: from === 'matrix' };
  const value = scalar(json);
  return {
    copy_key: copyKey,
    value: typeof value === 'string' ? value.slice(0, 200) : value,
    unlimited: false,
  };
};

/** A price a store can charge now: its product id is set and is not a placeholder. */
export const isChargeable = (row: Pick<PriceRow, 'provider_product_id'>): boolean =>
  row.provider_product_id.trim() !== '' &&
  !row.provider_product_id.startsWith(PLACEHOLDER_PRODUCT_PREFIX);

/**
 * The plans by rank. `prices` is `[]` for a plan no product sells (Free) and `null` for a plan
 * that is sold but has no chargeable price yet ("price not set"). Prices by provider, then interval.
 */
export const shapePlans = (
  plans: readonly PlanRow[],
  prices: readonly PriceRow[],
  soldPlans: ReadonlySet<PlanCode>,
): PlanList => ({
  plans: [...plans]
    .sort((a, b) => a.rank - b.rank || a.code.localeCompare(b.code))
    .map((p): Plan => {
      const chargeable = prices
        .filter((r) => r.plan_code === p.code && isChargeable(r))
        .map((r) => ({
          provider: r.provider,
          amount_usd_cents: Number(r.amount_usd_cents),
          currency: r.currency,
          interval: r.interval,
          trial_days: Number(r.trial_days),
        }))
        .sort(
          (a, b) =>
            a.provider.localeCompare(b.provider) ||
            a.interval.localeCompare(b.interval) ||
            a.amount_usd_cents - b.amount_usd_cents,
        );
      return {
        code: p.code,
        rank: Number(p.rank),
        name_key: p.name_key,
        tagline_key: p.tagline_key,
        key_perk_keys: p.key_perk_keys ?? [],
        tier_colour: { light: p.tier_colour_light, dark: p.tier_colour_dark },
        prices: !soldPlans.has(p.code) ? [] : chargeable.length > 0 ? chargeable : null,
      };
    }),
});

/**
 * The compare rows to show, a row whose flag is off left out. Each cell carries the stored copy
 * key and the value from the row's source: the matrix for the plan's role (an entitlement key),
 * else the row's remote config value, the same for every plan.
 */
export const shapeCompareRows = (
  rows: readonly CompareRowData[],
  flagOn: (key: string) => boolean,
): PlanCompareRow[] =>
  rows
    .filter((r) => r.feature_flag === null || flagOn(r.feature_flag))
    .map((r) => {
      const from =
        r.entitlement_key !== null ? 'matrix' : r.remote_config_key !== null ? 'config' : null;
      const pick = (role: string | null) => (from === 'matrix' ? role : r.config_source);
      return {
        key: r.key,
        label_key: r.label_key,
        note_key: r.note_key,
        values: {
          free: cellFrom(r.free_value_key, pick(r.free_source), from),
          premium: cellFrom(r.premium_value_key, pick(r.premium_source), from),
          gold: cellFrom(r.gold_value_key, pick(r.gold_source), from),
        },
      };
    });

/** A strong entity tag of the exact body; equal bodies always share one. */
export const plansETag = (body: PlanList | PublicPlanList): string =>
  `"${createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex').slice(0, 32)}"`;

/**
 * `Cache-Control` from `plans.cache_max_age_seconds`. Unset (an admin cleared it) means caches
 * must ask again each time, never a duration invented here.
 */
export const plansCacheControl = (maxAgeSeconds: number | null): string =>
  maxAgeSeconds === null ? 'no-cache' : `public, max-age=${maxAgeSeconds}`;
