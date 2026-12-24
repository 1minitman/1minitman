import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { AdminRevenueQuerySchema } from './admin-billing';
import {
  AdminAnalyticsFunnelQuerySchema,
  AdminAnalyticsMarketsQuerySchema,
  AdminAnalyticsRangeQuerySchema,
  AdminAnalyticsRetentionQuerySchema,
} from './admin-analytics';
import { boundedText } from './text';

// A34 saved reports and scheduled exports (MOD-18-API-05, P-0955; MOD-18 plan §4.1, rules 11 and
// 18–20; [ADM A34]). A report saves a tab and its filters; a schedule sends a report's export to
// admins on a calendar. Bounds are the schema's own [SQL].

export const ANALYTICS_REPORT_TABS = [
  'funnel',
  'retention',
  'matching_health',
  'safety',
  'revenue',
  'markets',
] as const;
export type AnalyticsReportTab = (typeof ANALYTICS_REPORT_TABS)[number];

/**
 * Rule 11: a report's `query` is the tab's own filters and nothing else, so no member id can be
 * saved. Each is the tab's query schema made strict (an unknown field is refused, its checks
 * kept); Revenue embeds A23's views, so it takes A23's query.
 */
export const ANALYTICS_REPORT_QUERY_SCHEMAS = {
  funnel: AdminAnalyticsFunnelQuerySchema.strict(),
  retention: AdminAnalyticsRetentionQuerySchema.strict(),
  matching_health: AdminAnalyticsRangeQuerySchema.strict(),
  safety: AdminAnalyticsRangeQuerySchema.strict(),
  revenue: AdminRevenueQuerySchema.strict(),
  markets: AdminAnalyticsMarketsQuerySchema.strict(),
} satisfies Record<AnalyticsReportTab, z.ZodType>;

const Id = z.uuid();
const Timestamp = z.iso.datetime();
const ReportName = boundedText({ min: 1, max: 80 });
/** The tab's filters as A34 sends them (query-string values); checked per tab (rule 11). */
const ReportQuery = z.record(z.string(), z.unknown());

export const AnalyticsReportIdParamsSchema = z
  .object({ id: Id })
  .openapi('AnalyticsReportIdParams');

export const AnalyticsReportSchema = z
  .object({
    id: Id,
    owner_admin_id: Id,
    name: z.string(),
    tab: z.enum(ANALYTICS_REPORT_TABS),
    query: ReportQuery,
    shared_role_id: Id.nullable(),
    /** The admin's own report (editable) or one shared with a role they hold (read only). */
    mine: z.boolean(),
    created_at: Timestamp,
    updated_at: Timestamp,
    last_opened_at: Timestamp.nullable(),
  })
  .openapi('AnalyticsReport');

export const AnalyticsReportsSchema = z
  .object({ items: z.array(AnalyticsReportSchema) })
  .openapi('AnalyticsReports');

export const AnalyticsReportCreateSchema = z
  .object({
    name: ReportName,
    tab: z.enum(ANALYTICS_REPORT_TABS),
    query: ReportQuery,
    shared_role_id: Id.nullable().optional(),
  })
  .strict()
  .openapi('AnalyticsReportCreate');

export const AnalyticsReportPatchSchema = z
  .object({
    name: ReportName.optional(),
    query: ReportQuery.optional(),
    shared_role_id: Id.nullable().optional(),
  })
  .strict()
  .openapi('AnalyticsReportPatch');

// ---- schedules

export const ANALYTICS_SCHEDULE_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
/** CSV only until a library for XLSX and PDF is chosen (GAP-MOD18-24). */
export const ANALYTICS_SCHEDULE_FORMATS = ['csv'] as const;

const LocalTime = z
  .string()
  .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
  .openapi({ description: 'HH:MM in the schedule’s time zone.', example: '08:00' });

export const AnalyticsScheduleSchema = z
  .object({
    id: Id,
    report_id: Id,
    frequency: z.enum(ANALYTICS_SCHEDULE_FREQUENCIES),
    format: z.string(),
    /** Active admin users only (rule 18): an address cannot be given. */
    recipient_admin_ids: z.array(Id),
    run_time_local: LocalTime,
    run_weekday: z.number().int().min(1).max(7).nullable(),
    run_monthday: z.number().int().min(1).max(28).nullable(),
    timezone: z.string(),
    /** Computed in the schedule's time zone (rule 19). */
    next_run_at: Timestamp,
    last_run_at: Timestamp.nullable(),
    last_run_status: z.enum(['sent', 'failed']).nullable(),
    last_export_id: Id.nullable(),
    is_active: z.boolean(),
    created_by: Id.nullable(),
    created_at: Timestamp,
  })
  .openapi('AnalyticsSchedule');

export const AnalyticsSchedulesSchema = z
  .object({ items: z.array(AnalyticsScheduleSchema) })
  .openapi('AnalyticsSchedules');

const Recipients = z.array(Id).min(1).max(20);
const Weekday = z.number().int().min(1).max(7);
const Monthday = z.number().int().min(1).max(28);

/** Rule 19: weekly takes `run_weekday` (1 = Monday), monthly `run_monthday` (1–28). */
export const AnalyticsScheduleCreateSchema = z
  .object({
    report_id: Id,
    frequency: z.enum(ANALYTICS_SCHEDULE_FREQUENCIES),
    format: z.enum(ANALYTICS_SCHEDULE_FORMATS).default('csv'),
    recipient_admin_ids: Recipients,
    run_time_local: LocalTime.default('08:00'),
    run_weekday: Weekday.nullable().optional(),
    run_monthday: Monthday.nullable().optional(),
    timezone: z.string().min(1).default('Africa/Lagos'),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AnalyticsScheduleCreate');

export const AnalyticsSchedulePatchSchema = z
  .object({
    frequency: z.enum(ANALYTICS_SCHEDULE_FREQUENCIES).optional(),
    format: z.enum(ANALYTICS_SCHEDULE_FORMATS).optional(),
    recipient_admin_ids: Recipients.optional(),
    run_time_local: LocalTime.optional(),
    run_weekday: Weekday.nullable().optional(),
    run_monthday: Monthday.nullable().optional(),
    timezone: z.string().min(1).optional(),
    is_active: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AnalyticsSchedulePatch');

export const AnalyticsScheduleDeleteSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AnalyticsScheduleDelete');

// ---- the export (MOD-18-API-05b, P-0965)

/**
 * `POST /analytics/exports`: a tab and its filters (rule 11, as a saved report's) as CSV. The
 * requesting admin's `analytics.export` scopes are kept with the request, so the file shows what
 * they could see when they asked (rule 13). XLSX and PDF wait for a library (GAP-MOD18-24).
 */
export const AnalyticsExportRequestSchema = z
  .object({
    tab: z.enum(ANALYTICS_REPORT_TABS),
    query: ReportQuery,
    format: z.enum(ANALYTICS_SCHEDULE_FORMATS),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AnalyticsExportRequest');
