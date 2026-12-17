import type { PlanCode, PlanList, PublicPlanList } from '@1minitman/contracts';
import {
  FREE_PLAN_ROLE,
  plansCacheControl,
  plansETag,
  shapeCompareRows,
  shapePlans,
  type CompareRowData,
  type PlanRow,
  type PriceRow,
} from '../domain/plans';

// Plans read (MOD-10-API-01, P-0506; TRX-297). Each read goes to the store: the response is
// cached by the edge and browsers for `plans.cache_max_age_seconds`, not by the API.

export interface PlansStore {
  /** Active plans. */
  plans(): Promise<PlanRow[]>;
  /** Current prices of active products tied to a plan, with their store product ids. */
  prices(): Promise<PriceRow[]>;
  /** The plans an active product sells (whatever its prices). */
  soldPlans(): Promise<PlanCode[]>;
  /** Active compare rows, by `sort`, with their sources (Free read from `freeRole`). */
  compareRows(freeRole: string): Promise<CompareRowData[]>;
}

export interface PlansDeps {
  store: PlansStore;
  /** `plans.cache_max_age_seconds`, read at each request; null when an admin has unset it. */
  maxAgeSeconds: () => Promise<number | null>;
  /** Whether a feature flag is on for the website (compare rows behind a flag). */
  flagOn: (key: string) => Promise<boolean>;
}

export interface PlansResponse<T> {
  body: T;
  etag: string;
  cacheControl: string;
}

export const createPlans = (deps: PlansDeps) => {
  const plans = async (): Promise<PlanList> => {
    const [rows, prices, sold] = await Promise.all([
      deps.store.plans(),
      deps.store.prices(),
      deps.store.soldPlans(),
    ]);
    return shapePlans(rows, prices, new Set(sold));
  };

  return {
    /** `GET /v1/plans`. */
    async member(): Promise<PlansResponse<PlanList>> {
      const [body, maxAge] = await Promise.all([plans(), deps.maxAgeSeconds()]);
      return { body, etag: plansETag(body), cacheControl: plansCacheControl(maxAge) };
    },

    /** `GET /public/v1/plans`: the plans plus the compare rows. */
    async public(): Promise<PlansResponse<PublicPlanList>> {
      const [list, rows, maxAge] = await Promise.all([
        plans(),
        deps.store.compareRows(FREE_PLAN_ROLE),
        deps.maxAgeSeconds(),
      ]);
      const flags = new Map<string, boolean>();
      for (const key of new Set(rows.flatMap((r) => (r.feature_flag ? [r.feature_flag] : [])))) {
        flags.set(key, await deps.flagOn(key));
      }
      const body: PublicPlanList = {
        ...list,
        compare_rows: shapeCompareRows(rows, (key) => flags.get(key) === true),
      };
      return { body, etag: plansETag(body), cacheControl: plansCacheControl(maxAge) };
    },
  };
};
export type Plans = ReturnType<typeof createPlans>;
