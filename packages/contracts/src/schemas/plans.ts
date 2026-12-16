import { z } from 'zod';
import { HexColourSchema, UsdCentsSchema } from './primitives';

// `GET /v1/plans` and `GET /public/v1/plans` (MOD-10-API-01, P-0506; TRX-297): the plans, their
// chargeable list prices per provider and, on the public surface, the compare rows. Everything
// comes from data (`plans`, `v_public_plan_prices`, `plan_compare_rows`); no product id, store
// product id or other vendor key is ever returned.

/** `plan_t` [SQL]. */
export const PLAN_CODES = ['free', 'premium', 'gold'] as const;
export const PlanCodeSchema = z.enum(PLAN_CODES);
export type PlanCode = z.infer<typeof PlanCodeSchema>;

/** `payment_provider_t` [SQL]; `stripe` is a legacy value no new price uses (OD-14). */
export const PLAN_PRICE_PROVIDERS = ['app_store', 'google_play', 'stripe', 'flutterwave'] as const;

/** `billing_interval_t` [SQL]. */
export const PLAN_PRICE_INTERVALS = ['none', 'month'] as const;

export const PlanPriceSchema = z
  .object({
    provider: z.enum(PLAN_PRICE_PROVIDERS),
    amount_usd_cents: UsdCentsSchema,
    currency: z.string().regex(/^[A-Z]{3}$/),
    interval: z.enum(PLAN_PRICE_INTERVALS),
    trial_days: z.number().int().nonnegative(),
  })
  .meta({
    id: 'PlanPrice',
    description:
      'A current list price a store can charge: active, not ended, and with a real store product ' +
      '(a `TBD:` placeholder id is never shown; GAP-MOD10-30).',
  });

export const PlanSchema = z
  .object({
    code: PlanCodeSchema,
    rank: z.number().int().nonnegative(),
    name_key: z.string(),
    tagline_key: z.string().nullable(),
    key_perk_keys: z.array(z.string()).max(50),
    tier_colour: z.object({ light: HexColourSchema, dark: HexColourSchema }),
    prices: z
      .array(PlanPriceSchema)
      .max(20)
      .nullable()
      .meta({
        description:
          '`[]`: the plan is sold by no product (Free). `null`: the plan is sold, but no price can ' +
          'be charged yet ("price not set": every price is still a store placeholder or none is ' +
          'active; GAP-MOD10-30).',
      }),
  })
  .meta({ id: 'Plan' });
export type Plan = z.infer<typeof PlanSchema>;

export const PlanListSchema = z
  .object({ plans: z.array(PlanSchema).max(10) })
  .meta({ id: 'PlanList', description: 'Active plans, by rank.' });
export type PlanList = z.infer<typeof PlanListSchema>;

/** One plan's compare cell: the stored copy key and the value resolved from data. */
export const PlanCompareCellSchema = z
  .object({
    copy_key: z.string().nullable().meta({
      description: 'The cell’s copy key as `plan_compare_rows` holds it; `null` where none is set.',
    }),
    value: z
      .union([z.boolean(), z.number(), z.string().max(200)])
      .nullable()
      .meta({
        description:
          'From the entitlement matrix when the row has an entitlement key, else from its public ' +
          'config key. The matrix is read for the plan’s role (Free is role ACTIVE, verified ' +
          'free; Premium and Gold `plans.grants_role`); a config value is the same for every ' +
          'plan. `null` when the row has no ' +
          'source, the value is not set or not public, or it is unlimited (see `unlimited`).',
      }),
    unlimited: z.boolean().meta({
      description: 'True when the matrix holds `null` for the role: no limit.',
    }),
  })
  .meta({
    id: 'PlanCompareCell',
    description:
      'The client shows the copy key’s text when copy_key is set, otherwise the value (unlimited ' +
      'when unlimited is true).',
  });
export type PlanCompareCell = z.infer<typeof PlanCompareCellSchema>;

export const PlanCompareRowSchema = z
  .object({
    key: z.string(),
    label_key: z.string(),
    note_key: z.string().nullable(),
    values: z.object({
      free: PlanCompareCellSchema,
      premium: PlanCompareCellSchema,
      gold: PlanCompareCellSchema,
    }),
  })
  .meta({ id: 'PlanCompareRow' });
export type PlanCompareRow = z.infer<typeof PlanCompareRowSchema>;

export const PublicPlanListSchema = z
  .object({
    ...PlanListSchema.shape,
    compare_rows: z.array(PlanCompareRowSchema).max(200),
  })
  .meta({
    id: 'PublicPlanList',
    description:
      'The plans, plus the active compare rows by `sort`; a row whose feature flag is off is left out.',
  });
export type PublicPlanList = z.infer<typeof PublicPlanListSchema>;
