import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PlansStore } from '../application/plans';
import type { CompareRowData, PlanRow, PriceRow } from '../domain/plans';
import type { PlanCode } from '@1minitman/contracts';

// Plans read on the member login (`DATABASE_URL`): the billing catalogue tables have no row-level
// security (MOD-10-DB-01). Prices are `v_public_plan_prices`' rows (active product, active price,
// no `valid_to`) with the store product id, which the domain uses and never returns.

export const postgresPlansStore = (database: Database): PlansStore => ({
  async plans() {
    return (await database.db.execute(sql`
      SELECT code::text AS code, rank, name_key, tagline_key, key_perk_keys,
             tier_colour_light, tier_colour_dark
        FROM plans WHERE is_active`)) as unknown as PlanRow[];
  },

  async prices() {
    return (await database.db.execute(sql`
      SELECT p.plan_code::text AS plan_code, pr.provider::text AS provider,
             pr.provider_product_id, pr.amount_usd_cents, pr.currency,
             pr.interval::text AS interval, pr.trial_days
        FROM products p
        JOIN prices pr ON pr.product_id = p.id AND pr.is_active AND pr.valid_to IS NULL
       WHERE p.is_active AND p.plan_code IS NOT NULL`)) as unknown as PriceRow[];
  },

  async soldPlans() {
    const rows = (await database.db.execute(sql`
      SELECT DISTINCT plan_code::text AS plan_code
        FROM products WHERE is_active AND plan_code IS NOT NULL`)) as unknown as {
      plan_code: PlanCode;
    }[];
    return rows.map((r) => r.plan_code);
  },

  async compareRows() {
    return (await database.db.execute(sql`
      SELECT key, label_key, note_key, free_value_key, premium_value_key, gold_value_key,
             feature_flag
        FROM plan_compare_rows WHERE is_active
       ORDER BY sort, key`)) as unknown as CompareRowData[];
  },
});
