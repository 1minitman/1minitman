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

  async compareRows(freeRole) {
    // Each source as JSON text: SQL NULL when there is no value, 'null' for the matrix's
    // unlimited. Premium and Gold read the role their plan grants. Only a public remote config
    // key is read: these routes are shared-cached, so an internal key reads as unset.
    return (await database.db.execute(sql`
      SELECT r.key, r.label_key, r.note_key, r.free_value_key, r.premium_value_key,
             r.gold_value_key, r.feature_flag, r.entitlement_key, r.remote_config_key,
             (SELECT e.value::text FROM role_entitlements e
               WHERE e.entitlement_key = r.entitlement_key
                 AND e.role = ${freeRole}::member_role_t) AS free_source,
             (SELECT e.value::text FROM role_entitlements e JOIN plans p ON p.grants_role = e.role
               WHERE e.entitlement_key = r.entitlement_key AND p.code = 'premium') AS premium_source,
             (SELECT e.value::text FROM role_entitlements e JOIN plans p ON p.grants_role = e.role
               WHERE e.entitlement_key = r.entitlement_key AND p.code = 'gold') AS gold_source,
             (SELECT c.value::text FROM remote_config c
               WHERE c.key = r.remote_config_key AND c.is_public)
               AS config_source
        FROM plan_compare_rows r WHERE r.is_active
       ORDER BY r.sort, r.key`)) as unknown as CompareRowData[];
  },
});
