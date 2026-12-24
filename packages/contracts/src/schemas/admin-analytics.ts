import { z } from '@hono/zod-openapi';
import { APP_LOCALES, CalendarDateSchema, IsoCountrySchema } from './primitives';

/*
 * MOD-18 business analytics on `/admin/v1` (MOD-18-API-04b, P-0607; MOD-18 plan §3.5 registry,
 * §4.1, §4.3 rules 11, 12 and 15; [ADM A34]; TRX-392). Every response is an aggregate: no member
 * id, no report text (rule 11). Every count of members is an `AnalyticsMemberCell` and every rate
 * an `AnalyticsRateCell`, so a value under 10 can only leave as "<10" (rule 12, P-0606); the few
 * bare integers count events (matches, escalations), never members. The definitions are P-0606's
 * (coordinator, 16 Dec 2026), quoted in each description.
 */

/** Rule 12: a count of members, or "<10" (`suppressed`, no value) when it is 1–9. Zero is shown. */
export const AnalyticsMemberCellSchema = z
  .object({
    value: z.number().int().nonnegative().nullable(),
    suppressed: z.boolean(),
  })
  .openapi('AnalyticsMemberCell', {
    description:
      'A count of members. When it is 1 to 9, `suppressed` is true and `value` is null: the console shows "<10" (rule 12). Zero is shown.',
  });

/** Rule 12 for a rate: both parts and the rate, or all suppressed. */
export const AnalyticsRateCellSchema = z
  .object({
    numerator: z.number().int().nonnegative().nullable(),
    denominator: z.number().int().nonnegative().nullable(),
    /** numerator ÷ denominator × the metric's scale, four decimals; null when the denominator is 0. */
    rate: z.number().nonnegative().nullable(),
    suppressed: z.boolean(),
  })
  .openapi('AnalyticsRateCell', {
    description:
      'A rate, to four decimals. Suppressed, both parts and the rate, when the members behind its denominator number 1 to 9, or when its numerator counts members and is 1 to 9; a numerator counting events (reports, blocks, matches, sessions) follows the denominator rule only (rule 12).',
  });

const DAY_MS = 86_400_000;
const realDay = (day: string): number => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? ms : Number.NaN;
};

/**
 * Rule 15's bound: a range of real calendar dates (UTC), `from` ≤ `to`, at most 90 days. Shared
 * with the A33 overview's query (P-0970).
 */
export const rangeChecked = <
  T extends z.ZodObject<{ from: typeof CalendarDateSchema; to: typeof CalendarDateSchema }>,
>(
  schema: T,
) =>
  schema.superRefine((value, ctx) => {
    const from = realDay(value.from as string);
    const to = realDay(value.to as string);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'Expected real calendar dates' });
      return;
    }
    if (to < from) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to is before from' });
    else if ((to - from) / DAY_MS + 1 > 90) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'At most 90 days' });
    }
  });

export const rangeShape = {
  from: CalendarDateSchema.describe('First UTC day, inclusive.'),
  to: CalendarDateSchema.describe('Last UTC day, inclusive; at most 90 days on.'),
};

export const ANALYTICS_FUNNEL_STEPS = [
  'signup',
  'onboarded',
  'verified',
  'first_match',
  'first_intro',
  'first_chat',
  'paid',
] as const;
export const ANALYTICS_FUNNEL_BREAKDOWNS = [
  'country',
  'platform',
  'signup_path',
  'locale',
] as const;
export const ANALYTICS_SIGNUP_PATHS = ['email', 'google', 'apple'] as const;
export const ANALYTICS_PLATFORMS = ['ios', 'android', 'web', 'unknown'] as const;

export const AdminAnalyticsFunnelQuerySchema = rangeChecked(
  z.object({
    ...rangeShape,
    within_days: z.coerce
      .number()
      .pipe(z.union([z.literal(7), z.literal(30), z.literal(90)]))
      .default(30),
    country: IsoCountrySchema.optional(),
    platform: z.enum(ANALYTICS_PLATFORMS).optional(),
    signup_path: z.enum(ANALYTICS_SIGNUP_PATHS).optional(),
    locale: z.enum(APP_LOCALES).optional(),
    breakdown: z.enum(ANALYTICS_FUNNEL_BREAKDOWNS).optional(),
  }),
).openapi('AdminAnalyticsFunnelQuery');

const FunnelStepSchema = z.object({
  step: z.enum(ANALYTICS_FUNNEL_STEPS),
  members: AnalyticsMemberCellSchema,
  /** Members at this step ÷ at the step before; null for the first step or when either is suppressed or the step before is 0. */
  conversion: z.number().nonnegative().nullable(),
});

export const AdminAnalyticsFunnelSchema = z
  .object({
    /** One row per segment value when broken down; empty otherwise. */
    segments: z.array(z.object({ segment: z.string(), steps: z.array(FunnelStepSchema) })),
    /** Each step's total; `members` is null (withheld) where a segment's cell at that step is suppressed. */
    total: z.array(
      z.object({
        step: z.enum(ANALYTICS_FUNNEL_STEPS),
        members: AnalyticsMemberCellSchema.nullable(),
        conversion: z.number().nonnegative().nullable(),
      }),
    ),
  })
  .openapi('AdminAnalyticsFunnel');

export const AdminAnalyticsRetentionQuerySchema = rangeChecked(
  z.object({
    ...rangeShape,
    cohort: z.enum(['week', 'month']).default('week'),
    metric: z.enum(['signup', 'verified']).default('signup'),
    periods: z.coerce.number().int().min(1).max(13).default(8),
    country: IsoCountrySchema.optional(),
  }),
)
  .refine((value) => value.cohort === 'week' || value.periods <= 3, {
    path: ['periods'],
    message: 'At most 3 months',
  })
  .openapi('AdminAnalyticsRetentionQuery');

export const AdminAnalyticsRetentionSchema = z
  .object({
    rows: z.array(
      z.object({
        /** The cohort's first UTC day (a Monday, or the 1st). */
        cohort: CalendarDateSchema,
        size: AnalyticsMemberCellSchema,
        periods: z.array(
          z.object({
            n: z.number().int().nonnegative(),
            active: AnalyticsMemberCellSchema,
            share: z.number().min(0).max(1).nullable(),
          }),
        ),
      }),
    ),
  })
  .openapi('AdminAnalyticsRetention');

export const AdminAnalyticsRangeQuerySchema = rangeChecked(
  z.object({ ...rangeShape, country: IsoCountrySchema.optional() }),
).openapi('AdminAnalyticsRangeQuery');

export const AdminAnalyticsMarketsQuerySchema = rangeChecked(z.object(rangeShape)).openapi(
  'AdminAnalyticsMarketsQuery',
);

export const AdminAnalyticsMatchingSchema = z
  .object({
    match_rate: AnalyticsRateCellSchema,
    maybe_share: AnalyticsRateCellSchema,
    intro_start_rate: AnalyticsRateCellSchema,
    intro_completion: AnalyticsRateCellSchema,
    keep_talking_rate: AnalyticsRateCellSchema,
    expired_intro_rate: AnalyticsRateCellSchema,
  })
  .openapi('AdminAnalyticsMatching');

export const AdminAnalyticsSafetySchema = z
  .object({
    active_members: AnalyticsMemberCellSchema.describe(
      'Members in scope whose latest activity (`users.last_active_at`, operational data, not consent-gated analytics) falls in the range: the base of the per-1,000 rates (DEC-046). Latest activity; ranges ending in the past undercount members active since.',
    ),
    reports_per_1000_active: AnalyticsRateCellSchema,
    fake_or_scam_reports_per_1000_active: AnalyticsRateCellSchema,
    report_sla_compliance: AnalyticsRateCellSchema,
    under_one_hour_compliance: AnalyticsRateCellSchema,
    escalation_acknowledge: z.object({
      /** Null when suppressed (its members 1–9) or none acknowledged. */
      median_seconds: z.number().nonnegative().nullable(),
      /** Escalations (events), not members. */
      acknowledged: z.number().int().nonnegative(),
      /** Escalations created and not acknowledged (events). */
      open: z.number().int().nonnegative(),
      suppressed: z.boolean(),
    }),
    blocks_per_1000_active: AnalyticsRateCellSchema,
    restriction_rate: AnalyticsRateCellSchema,
    appeal_overturn_rate: AnalyticsRateCellSchema,
  })
  .openapi('AdminAnalyticsSafety');

export const AdminAnalyticsMarketsSchema = z
  .object({
    rows: z.array(
      z.object({
        country: z.string().regex(/^[A-Z]{2}$/),
        signups: AnalyticsMemberCellSchema,
        verified: AnalyticsMemberCellSchema,
        /** Matches with a member of the country on either side (events). */
        matches: z.number().int().nonnegative(),
        active: AnalyticsMemberCellSchema.describe(
          'Members in scope whose latest activity (`users.last_active_at`, operational data, not consent-gated analytics) falls in the range: the base of the per-1,000 rates (DEC-046). Latest activity; ranges ending in the past undercount members active since.',
        ),
        reports_per_1000_active: AnalyticsRateCellSchema,
        paid: AnalyticsMemberCellSchema,
      }),
    ),
    /** Null where a country's cell in the column is suppressed (rule 12). */
    total: z.object({
      signups: AnalyticsMemberCellSchema.nullable(),
      verified: AnalyticsMemberCellSchema.nullable(),
      /** Distinct matches (events). */
      matches: z.number().int().nonnegative(),
      active: AnalyticsMemberCellSchema.nullable(),
      reports_per_1000_active: AnalyticsRateCellSchema.nullable(),
      paid: AnalyticsMemberCellSchema.nullable(),
    }),
  })
  .openapi('AdminAnalyticsMarkets');

export type AdminAnalyticsFunnelQuery = z.infer<typeof AdminAnalyticsFunnelQuerySchema>;
export type AdminAnalyticsFunnel = z.infer<typeof AdminAnalyticsFunnelSchema>;
export type AdminAnalyticsRetentionQuery = z.infer<typeof AdminAnalyticsRetentionQuerySchema>;
export type AdminAnalyticsRetention = z.infer<typeof AdminAnalyticsRetentionSchema>;
export type AdminAnalyticsRangeQuery = z.infer<typeof AdminAnalyticsRangeQuerySchema>;
export type AdminAnalyticsMarketsQuery = z.infer<typeof AdminAnalyticsMarketsQuerySchema>;
export type AdminAnalyticsMatching = z.infer<typeof AdminAnalyticsMatchingSchema>;
export type AdminAnalyticsSafety = z.infer<typeof AdminAnalyticsSafetySchema>;
export type AdminAnalyticsMarkets = z.infer<typeof AdminAnalyticsMarketsSchema>;
