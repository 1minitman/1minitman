import { z } from '@hono/zod-openapi';
import { METRIC_IDS } from '../analytics/metrics';
import { rangeChecked, rangeShape } from './admin-analytics';
import { IsoCountrySchema } from './primitives';

/*
 * The A33 overview, `GET /admin/v1/overview` (MOD-18-API-03, P-0970, TRX-745; MOD-18 plan §3.2,
 * §4.1, §4.3 rules 12, 13, 15, 16 and 17; [ADM A33]; coordinator rulings of 24 Dec 2026). Every
 * tile and chart names a registered metric (`definition_id`, rule 17), and a tile the admin lacks
 * the permission for is absent, never zeroed (rule 13). Counts of members leave as "<10" when they
 * are 1–9 (rule 12). No member id is returned (rule 11).
 */

export const OVERVIEW_INTERVALS = ['day', 'week'] as const;

const metricId = z.enum(METRIC_IDS as unknown as [string, ...string[]]);

export const AdminOverviewQuerySchema = rangeChecked(
  z.object({
    ...rangeShape,
    /** One member country, within the admin's scope; all the admin may see when absent. */
    country: IsoCountrySchema.optional(),
    /** The series' step: a UTC day, or an ISO week from its Monday. */
    interval: z.enum(OVERVIEW_INTERVALS).default('day'),
  }),
).openapi('AdminOverviewQuery');

/** A figure: a count, cents or minutes; a count of members 1–9 is suppressed (rule 12). */
const FigureSchema = z.object({
  value: z.number().int().nullable(),
  suppressed: z.boolean(),
});

export const AdminOverviewPointSchema = FigureSchema.extend({
  /** The bucket's first UTC day (a Monday for a week). */
  start: z.string(),
}).openapi('AdminOverviewPoint');

export const AdminOverviewTileSchema = z
  .object({
    id: metricId,
    /** The registered metric whose definition the console shows under the tile (rule 17). */
    definition_id: metricId,
    value: z.number().int().nullable(),
    suppressed: z.boolean(),
    /** Queue tiles: the items past their due time now; null elsewhere. */
    overdue: z.number().int().nullable(),
    /** The previous period of the same length; null for live tiles or outside the view's days. */
    comparison: FigureSchema.nullable(),
    /** One point per interval for period tiles; null for live tiles. */
    series: z.array(AdminOverviewPointSchema).nullable(),
    /** The view's last refresh (rule 16); null for figures read live. */
    as_of: z.string().nullable(),
    /** The console page the tile opens. */
    link: z.string(),
    /** The figure has no country dimension, so a country choice or a country scope shows none. */
    all_markets_only: z.boolean(),
  })
  .openapi('AdminOverviewTile');

export const AdminOverviewChartSchema = z
  .object({
    id: z.enum(['signups_vs_verified', 'gross_revenue_by_product']),
    definition_ids: z.array(metricId),
    as_of: z.string().nullable(),
    all_markets_only: z.boolean(),
    /** One line per key (a metric id, or a product code for revenue). */
    lines: z.array(z.object({ key: z.string(), points: z.array(AdminOverviewPointSchema) })),
  })
  .openapi('AdminOverviewChart');

export const AdminOverviewSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    interval: z.enum(OVERVIEW_INTERVALS),
    country: z.string().nullable(),
    tiles: z.array(AdminOverviewTileSchema),
    charts: z.array(AdminOverviewChartSchema),
    /**
     * P-1348 (GAP-MOD18-05): the date ranges to offer, in days (1 is Today), from
     * `analytics.overview_ranges_days`; whole days within rule 15's 90-day bound, in order.
     */
    range_options_days: z.array(z.number().int().min(1).max(90)),
  })
  .openapi('AdminOverview');

export type AdminOverviewQuery = z.infer<typeof AdminOverviewQuerySchema>;
export type AdminOverview = z.infer<typeof AdminOverviewSchema>;
export type AdminOverviewTile = z.infer<typeof AdminOverviewTileSchema>;
export type AdminOverviewChart = z.infer<typeof AdminOverviewChartSchema>;
export type AdminOverviewPoint = z.infer<typeof AdminOverviewPointSchema>;
