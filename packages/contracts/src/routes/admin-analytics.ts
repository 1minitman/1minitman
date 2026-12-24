import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminAnalyticsFunnelQuerySchema,
  AdminAnalyticsFunnelSchema,
  AdminAnalyticsMarketsQuerySchema,
  AdminAnalyticsMarketsSchema,
  AdminAnalyticsMatchingSchema,
  AdminAnalyticsRangeQuerySchema,
  AdminAnalyticsRetentionQuerySchema,
  AdminAnalyticsRetentionSchema,
  AdminAnalyticsSafetySchema,
} from '../schemas/admin-analytics';
import { AdminMetricDefinitionsSchema } from '../schemas/admin-analytics-definitions';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/analytics` A34 tabs (MOD-18-API-04b, P-0607; MOD-18 plan §4.1, §4.3 rules 11, 12, 15;
// [ADM A34]; TRX-392). Read-only, `analytics.read`, scoped: a country grant reads its countries'
// members, a city grant its city's, a queue or own grant no member (empty aggregates; P-0606).
// No audit row, no analytics event (plan §4.1). The problems are the shared admin lists. A range
// longer than 90 days, backwards or not a real date is 422 `validation` (rule 15).

const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const base = {
  tags: ['Admin analytics'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'analytics.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const SCOPE =
  ' Scope: members of the admin’s countries (a country grant) or city (a city grant); a queue or own grant covers no member. Counts of members are cells: 1–9 shows "<10" (rule 12).';

export const adminAnalyticsFunnelRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/funnel',
  summary: 'The A34 funnel',
  description:
    'The cohort is the members who signed up on the range’s UTC days. A member reaches a step when it happened within 7, 30 or 90 days of sign-up and the member reached every step before it (an ordered funnel): onboarded (`onboarding_completed_at`), verified (`verified_at`), first match (any `matches` row, either side or kind), first intro (`intro_sessions.started_at`), first chat (a `conversations` row in state `open`), paid (the first succeeded production `purchase` or `trial_conversion` for `premium_monthly` or `gold_monthly`). Conversion = step n ÷ step n−1. Platform is the platform of the member’s first device (earliest `first_seen_at`, ties by id), `unknown` without one. Broken down by country, platform, sign-up path or locale, a total step is withheld (null) where a segment’s cell is suppressed.' +
    SCOPE,
  request: { query: AdminAnalyticsFunnelQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The funnel.', content: body(AdminAnalyticsFunnelSchema) },
  },
});

export const adminAnalyticsRetentionRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/retention',
  summary: 'The A34 retention heatmap',
  description:
    'Cohorts are calendar weeks (ISO) or months of sign-up or verification (`metric`), UTC, starting in the range. Period n is the n-th week or month from the cohort’s start; active = any `analytics_events` row in it (only members who allow analytics have events). At most 13 weeks or 3 months. A share is shown only when the cohort and the period’s count both are.' +
    SCOPE,
  request: { query: AdminAnalyticsRetentionQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The cohort matrix.', content: body(AdminAnalyticsRetentionSchema) },
  },
});

export const adminAnalyticsMatchingRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/matching',
  summary: 'The A34 matching health',
  description:
    'A reaction belongs to its actor, a match and its session to both members (in scope when either is). Match rate = matches created ÷ Like and Somewhat reactions sent, the same range. Maybe share, intro start rate and expired intro rate ÷ matches created; intro completion = started sessions `ended` or `decided` ÷ started; keep-talking = `both_keep` ÷ `decided`.' +
    SCOPE,
  request: { query: AdminAnalyticsRangeQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The rates.', content: body(AdminAnalyticsMatchingSchema) },
  },
});

export const adminAnalyticsSafetyRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/safety',
  summary: 'The A34 safety KPIs',
  description:
    'Counts and rates only: no report text, no member. Active = distinct members with an event in the range; a report is placed by the member reported. Reports, fake-or-scam reports (`fake`, `money`) and blocks per 1,000 active; SLA compliance = resolved before `sla_due_at` ÷ resolved; under-1-hour = `human_within_1h` reports first actioned (earliest `moderation_actions.created_at` for the case) within 60 minutes ÷ such reports; escalation acknowledge time = the median over escalations created in the range and acknowledged, the rest counted as open; restriction rate = members newly restricted ÷ active; appeal overturn = `overturned` ÷ (`upheld` + `overturned`) decided in the range.' +
    SCOPE,
  request: { query: AdminAnalyticsRangeQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The safety KPIs.', content: body(AdminAnalyticsSafetySchema) },
  },
});

export const adminAnalyticsMarketsRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/markets',
  summary: 'The A34 markets table',
  description:
    'Per member country in scope: sign-ups, verified, matches (either side; the total counts a match once), active members, reports per 1,000 active, and members whose first paid instant falls in the range. The total withholds (null) a column where a country’s cell is suppressed.' +
    SCOPE,
  request: { query: AdminAnalyticsMarketsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The markets table.', content: body(AdminAnalyticsMarketsSchema) },
  },
});

/** The A34 tabs, in console order. */
export const ADMIN_ANALYTICS_ROUTES = [
  adminAnalyticsFunnelRoute,
  adminAnalyticsRetentionRoute,
  adminAnalyticsMatchingRoute,
  adminAnalyticsSafetyRoute,
  adminAnalyticsMarketsRoute,
] as const;

// MOD-18-API-03 (P-0957, TRX-732): the metric registry (plan §3.5, rule 17). Under any
// `analytics.read` grant: the definitions hold no member data, so a scope narrows nothing.
export const adminAnalyticsDefinitionsRoute = createRoute({
  ...base,
  method: 'get',
  path: '/analytics/definitions',
  summary: 'The metric definitions',
  description:
    'Every registered metric of the overview and the A34 tabs: its id, area, unit, whether it counts members (1–9 shown as "<10", rule 12), the data path it is counted from, and the `i18n_strings` key of its definition. A tile or chart carries one of these ids (rule 17).',
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'),
    200: { description: 'The definitions.', content: body(AdminMetricDefinitionsSchema) },
  },
});
