import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AnalyticsExportRequestSchema,
  AnalyticsReportCreateSchema,
  AnalyticsReportIdParamsSchema,
  AnalyticsReportPatchSchema,
  AnalyticsReportSchema,
  AnalyticsReportsSchema,
  AnalyticsScheduleCreateSchema,
  AnalyticsScheduleDeleteSchema,
  AnalyticsSchedulePatchSchema,
  AnalyticsScheduleSchema,
  AnalyticsSchedulesSchema,
} from '../schemas/admin-analytics-reports';
import { AdminExportSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/analytics/reports` and `/analytics/schedules` (A34; MOD-18-API-05, P-0955; MOD-18
// plan §4.1, rules 11 and 18–20). A report saves a tab and its filters, private or shared with one
// role; reading your own and shared reports needs `analytics.read`, writing them
// `analytics.reports.manage` (your own only). A schedule sends a report's export to admins on a
// calendar, under `analytics.schedules.manage` with a reason. The export itself is P-0965; the
// runs are `exports.scheduled` (P-0956).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
] as const satisfies readonly ProblemCode[];
const WRITE_PROBLEMS = [...READ_PROBLEMS, 'duplicate'] as const satisfies readonly ProblemCode[];
const POST_PROBLEMS = [
  ...WRITE_PROBLEMS,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
/** A delete takes an Idempotency-Key too (P-0994): a retry is answered as the first was. */
const DELETE_PROBLEMS = [
  ...READ_PROBLEMS,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = (permission: string, tag: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const reportRead = base('analytics.read', 'Admin analytics reports');
const reportWrite = base('analytics.reports.manage', 'Admin analytics reports');
const schedules = base('analytics.schedules.manage', 'Admin analytics schedules');
const ok = <T>(description: string, schema: T) => ({ 200: { description, content: body(schema) } });
const created = <T>(description: string, schema: T) => ({
  201: { description, content: body(schema) },
});
const deleted = { 204: { description: 'Deleted.' } };

// ---- reports

export const adminAnalyticsReportsListRoute = createRoute({
  ...reportRead,
  method: 'get',
  path: '/analytics/reports',
  summary: 'Saved reports (A34)',
  description: 'The admin’s own reports and those shared with a role they hold; newest first.',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The reports.', AnalyticsReportsSchema),
  },
});

export const adminAnalyticsReportRoute = createRoute({
  ...reportRead,
  method: 'get',
  path: '/analytics/reports/{id}',
  summary: 'Open a saved report (A34)',
  description:
    'Sets `last_opened_at` (not audited: an aggregate read). Another admin’s report not shared with a role this admin holds is 404.',
  request: { params: AnalyticsReportIdParamsSchema },
  responses: { ...problemResponses(...READ_PROBLEMS), ...ok('The report.', AnalyticsReportSchema) },
});

export const adminAnalyticsReportCreateRoute = createRoute({
  ...reportWrite,
  method: 'post',
  path: '/analytics/reports',
  summary: 'Save a report (A34)',
  description:
    'The tab and its filters; `query` must be that tab’s filters only (rule 11: no member id, no other field). A name the admin already used is 409 `duplicate`. Audit `analytics.report.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(AnalyticsReportCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The report.', AnalyticsReportSchema),
  },
});

export const adminAnalyticsReportPatchRoute = createRoute({
  ...reportWrite,
  method: 'patch',
  path: '/analytics/reports/{id}',
  summary: 'Edit a saved report (A34)',
  description: 'The admin’s own reports only (another’s is 404). Audit `analytics.report.update`.',
  request: {
    params: AnalyticsReportIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AnalyticsReportPatchSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The report.', AnalyticsReportSchema),
  },
});

export const adminAnalyticsReportDeleteRoute = createRoute({
  ...reportWrite,
  method: 'delete',
  path: '/analytics/reports/{id}',
  summary: 'Delete a saved report (A34)',
  description:
    'The admin’s own reports only. Its schedules go with it (rule 20): audited `analytics.report.delete` and one `analytics.schedule.delete` each.',
  request: { params: AnalyticsReportIdParamsSchema, headers: IdempotencyHeadersSchema },
  responses: { ...problemResponses(...DELETE_PROBLEMS), ...deleted },
});

// ---- schedules

export const adminAnalyticsSchedulesListRoute = createRoute({
  ...schedules,
  method: 'get',
  path: '/analytics/schedules',
  summary: 'Scheduled exports (A34)',
  description: 'Every schedule, next run first.',
  request: { query: z.object({ report_id: z.uuid().optional() }) },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The schedules.', AnalyticsSchedulesSchema),
  },
});

export const adminAnalyticsScheduleCreateRoute = createRoute({
  ...schedules,
  method: 'post',
  path: '/analytics/schedules',
  summary: 'Schedule a report’s export (A34)',
  description:
    'Recipients are active admin users (rule 18); weekly needs `run_weekday`, monthly `run_monthday` (rule 19); `next_run_at` is computed in `timezone`. CSV only until GAP-MOD18-24. Audit `analytics.schedule.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(AnalyticsScheduleCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The schedule.', AnalyticsScheduleSchema),
  },
});

export const adminAnalyticsSchedulePatchRoute = createRoute({
  ...schedules,
  method: 'patch',
  path: '/analytics/schedules/{id}',
  summary: 'Edit or pause a schedule (A34)',
  description: '`next_run_at` is computed again. Audit `analytics.schedule.update`.',
  request: {
    params: AnalyticsReportIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AnalyticsSchedulePatchSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The schedule.', AnalyticsScheduleSchema),
  },
});

export const adminAnalyticsScheduleDeleteRoute = createRoute({
  ...schedules,
  method: 'delete',
  path: '/analytics/schedules/{id}',
  summary: 'Delete a schedule (A34)',
  description: 'Audit `analytics.schedule.delete`.',
  request: {
    params: AnalyticsReportIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AnalyticsScheduleDeleteSchema),
  },
  responses: { ...problemResponses(...DELETE_PROBLEMS), ...deleted },
});

// ---- the export (MOD-18-API-05b, P-0965)

export const adminAnalyticsExportRoute = createRoute({
  ...base('analytics.export', 'Admin analytics reports'),
  method: 'post',
  path: '/analytics/exports',
  summary: 'Ask for an analytics export (A34)',
  description:
    'A tab and its filters as CSV: one row per metric, a member count under 10 written `<10` and its value never (rule 12); a figure the tab leaves out (a total that would reveal one, a rate it cannot compute) is an empty cell. Step-up and a reason; the admin’s `analytics.export` scopes are kept with the request and applied to every read (rule 13). Queued at once (module `A34`, kind `analytics`). Audited `analytics.export.request`; the download `analytics.export.download`. XLSX and PDF wait for a library (GAP-MOD18-24).',
  request: { headers: IdempotencyHeadersSchema, body: json(AnalyticsExportRequestSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    202: { description: 'The queued export.', content: body(AdminExportSchema) },
  },
});
