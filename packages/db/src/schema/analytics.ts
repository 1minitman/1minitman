import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgMaterializedView,
  pgTable,
  pgView,
  smallint,
  text,
  time,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { consentKind } from './catalogues';
import { consentAction, gender, plan } from './identity';
import type { AppLocale } from './notifications';
import { platform } from './platform';
import { isoCountry, TIMESTAMPTZ } from './types';

// Analytics (MOD-18-DB-01; plan §3.1). Constraints, partitions and indexes are owned by the SQL
// migrations; models carry only what queries need: names, types, nullability, defaults.

/**
 * Our own append-only copy of product events, stored only after analytics consent (plan §4.3
 * rule 1). Partitioned monthly by `occurred_at` (`analytics_events_pYYYYMM`, made by
 * `partitions.ensure`), with `analytics_events_default` for a month that has none; the primary
 * key is (`occurred_at`, `id`). PII: pseudonymous (member and anonymous ids, no free text).
 */
export const analyticsEvents = pgTable('analytics_events', {
  id: bigint({ mode: 'number' })
    .notNull()
    .default(sql`nextval('analytics_events_id_seq'::regclass)`),
  occurredAt: timestamp('occurred_at', TIMESTAMPTZ).notNull(),
  receivedAt: timestamp('received_at', TIMESTAMPTZ).notNull().defaultNow(),
  userId: uuid('user_id'),
  anonId: uuid('anon_id'),
  sessionId: uuid('session_id'),
  /** `^[a-z0-9_.]{2,80}$` (CHECK). */
  eventName: text('event_name').notNull(),
  screenCode: text('screen_code'),
  platform: platform(),
  appVersion: text('app_version'),
  locale: text().$type<AppLocale>(),
  country: isoCountry(),
  plan: plan(),
  properties: jsonb().$type<Record<string, unknown>>().notNull().default({}),
});

/**
 * `v_current_consents` [SQL]: the latest `consent_records` row per member and kind. A plain
 * view (not security_invoker), so a member-surface read is not limited by the table's RLS.
 */
export const currentConsents = pgView('v_current_consents', {
  userId: uuid('user_id'),
  kind: consentKind().notNull(),
  action: consentAction().notNull(),
  version: text().notNull(),
  documentId: uuid('document_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull(),
}).existing();

// ---- MOD-18-DB-02 (P-0596; plan §3.1): rollups, installs, saved reports, research ----
// The materialized views are refreshed by `stats.refresh` (MOD-18-WRK-01) through the admin
// database only; a model never refreshes them. They are read by the admin API (`app_admin_api`)
// and hold aggregates only: no member-level row (coordinator, 16 Dec 2026).

/** `mv_admin_daily_kpis` [SQL]: the A33 overview, one row per day for the last 90 days. */
export const adminDailyKpis = pgMaterializedView('mv_admin_daily_kpis', {
  day: date({ mode: 'string' }),
  signups: bigint({ mode: 'number' }),
  onboardingCompleted: bigint('onboarding_completed', { mode: 'number' }),
  verified: bigint({ mode: 'number' }),
  matches: bigint({ mode: 'number' }),
  maybeMatches: bigint('maybe_matches', { mode: 'number' }),
  introsStarted: bigint('intros_started', { mode: 'number' }),
  chatsOpened: bigint('chats_opened', { mode: 'number' }),
  reports: bigint({ mode: 'number' }),
  grossUsdCents: numeric('gross_usd_cents'),
  messagesSent: bigint('messages_sent', { mode: 'number' }),
  introsCompleted: bigint('intros_completed', { mode: 'number' }),
  reportsOpenEndOfDay: bigint('reports_open_end_of_day', { mode: 'number' }),
}).existing();

/**
 * `mv_admin_daily_kpis_by_country` [SQL]: the overview by member country (`users.country`, `ZZ`:
 * none). `matches` counts kind `match` only and `maybeMatches` kind `maybe` (migration 0275).
 */
export const adminDailyKpisByCountry = pgMaterializedView('mv_admin_daily_kpis_by_country', {
  day: date({ mode: 'string' }),
  country: text(),
  signups: bigint({ mode: 'number' }),
  verified: bigint({ mode: 'number' }),
  matches: bigint({ mode: 'number' }),
  messagesSent: bigint('messages_sent', { mode: 'number' }),
  introsCompleted: bigint('intros_completed', { mode: 'number' }),
  reports: bigint({ mode: 'number' }),
  grossUsdCents: numeric('gross_usd_cents'),
  maybeMatches: bigint('maybe_matches', { mode: 'number' }),
}).existing();

/**
 * `stats_view_refreshes` (migration 0275, TRX-732): when each analytics view was last refreshed,
 * written only by `refresh_stats_view()`; the overview's `as_of` (rule 16).
 */
export const statsViewRefreshes = pgTable('stats_view_refreshes', {
  viewName: text('view_name').primaryKey(),
  refreshedAt: timestamp('refreshed_at', TIMESTAMPTZ).notNull(),
});

/** `mv_active_users_daily` [SQL]: distinct consenting members with an event, per day. */
export const activeUsersDaily = pgMaterializedView('mv_active_users_daily', {
  day: date({ mode: 'string' }),
  country: text(),
  platform: text(),
  activeMembers: bigint('active_members', { mode: 'number' }),
  source: text(),
}).existing();

/** `mv_moderation_sla` [SQL]: open and overdue cases per case kind. */
export const moderationSla = pgMaterializedView('mv_moderation_sla', {
  kind: text(),
  openCases: bigint('open_cases', { mode: 'number' }),
  overdue: bigint({ mode: 'number' }),
  oldestCreatedAt: timestamp('oldest_created_at', TIMESTAMPTZ),
}).existing();

/** `mv_revenue_daily` [SQL]: production revenue by day, provider, product and member country. */
export const revenueDaily = pgMaterializedView('mv_revenue_daily', {
  day: date({ mode: 'string' }),
  provider: text(),
  productCode: text('product_code'),
  country: text(),
  paidCount: bigint('paid_count', { mode: 'number' }),
  grossUsdCents: numeric('gross_usd_cents'),
  refundsUsdCents: numeric('refunds_usd_cents'),
}).existing();

/** `mv_city_weekly_joins` [SQL]: new verified members per city and week (MOD-07's D1 card). */
export const cityWeeklyJoins = pgMaterializedView('mv_city_weekly_joins', {
  cityId: integer('city_id'),
  weekStart: date('week_start', { mode: 'string' }),
  newVerifiedMembers: bigint('new_verified_members', { mode: 'number' }),
}).existing();

/** Store-reported installs, aggregates only; never joined to a member [OD-06]. */
export const storeInstallsDaily = pgTable('store_installs_daily', {
  day: date({ mode: 'string' }).notNull(),
  /** `ios` or `android` (CHECK). */
  platform: platform().notNull(),
  country: isoCountry().notNull(),
  installs: integer().notNull(),
  /** `store_report`, `api` or `manual` (CHECK). */
  source: text().notNull().default('store_report'),
  importedAt: timestamp('imported_at', TIMESTAMPTZ).notNull().defaultNow(),
  campaign: text().notNull().default(''),
});

// `web_redirects_daily` is modelled once, in `./cms` (0152, P-0553): typed values and the
// baseline's primary key.

/** A34 saved views; the query never holds a member id. */
export const analyticsSavedReports = pgTable('analytics_saved_reports', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  ownerAdminId: uuid('owner_admin_id').notNull(),
  name: text().notNull(),
  /** `funnel`, `retention`, `matching_health`, `safety`, `revenue` or `markets` (CHECK). */
  tab: text().notNull(),
  query: jsonb().$type<Record<string, unknown>>().notNull(),
  sharedRoleId: uuid('shared_role_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastOpenedAt: timestamp('last_opened_at', TIMESTAMPTZ),
});

/** A saved report delivered to admins on a schedule (`exports.scheduled`, MOD-18-WRK-02). */
export const scheduledExports = pgTable('scheduled_exports', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  reportId: uuid('report_id').notNull(),
  /** `daily`, `weekly` or `monthly` (CHECK). */
  frequency: text().notNull(),
  /** `csv`, `xlsx` or `pdf` (CHECK). */
  format: text().notNull().default('csv'),
  recipientAdminIds: uuid('recipient_admin_ids').array().notNull(),
  nextRunAt: timestamp('next_run_at', TIMESTAMPTZ).notNull(),
  lastRunAt: timestamp('last_run_at', TIMESTAMPTZ),
  lastExportId: uuid('last_export_id'),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  runTimeLocal: time('run_time_local').notNull().default('08:00:00'),
  runWeekday: smallint('run_weekday'),
  runMonthday: smallint('run_monthday'),
  timezone: text().notNull().default('Africa/Lagos'),
  /** `sent` or `failed` (CHECK). */
  lastRunStatus: text('last_run_status'),
});

/** A usability round (A35; [OD-26]). */
export const researchStudies = pgTable('research_studies', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  code: text().notNull(),
  name: text().notNull(),
  cityId: integer('city_id'),
  method: text().notNull().default('moderated_think_aloud'),
  startsOn: date('starts_on', { mode: 'string' }),
  endsOn: date('ends_on', { mode: 'string' }),
  targetSus: numeric('target_sus', { precision: 5, scale: 2 }).notNull().default('80'),
  targetTrust: numeric('target_trust', { precision: 4, scale: 2 }).notNull().default('8'),
  targetTaskSuccess: numeric('target_task_success', { precision: 4, scale: 3 })
    .notNull()
    .default('0.90'),
  /** `planned`, `running`, `analysing` or `closed` (CHECK). */
  status: text().notNull().default('planned'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  targetSessions: smallint('target_sessions'),
});

export const researchTasks = pgTable('research_tasks', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  studyId: uuid('study_id').notNull(),
  taskNo: smallint('task_no').notNull(),
  title: text().notNull(),
  startScreen: text('start_screen'),
  endScreen: text('end_screen'),
  successCriteria: text('success_criteria').notNull(),
  /** Time target in seconds (TRX-090, migration 0269); null: none. */
  targetTimeS: integer('target_time_s'),
});

/** Pseudonymous participants (`^P[0-9]{2}$`); identities stay on paper, outside the database. */
export const researchParticipants = pgTable('research_participants', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  studyId: uuid('study_id').notNull(),
  pseudonym: text().notNull(),
  /** `23-27`, `28-32`, `33-40` or `41-45` (CHECK). */
  ageBand: text('age_band'),
  gender: gender(),
  deviceModel: text('device_model'),
  /** `mobile_data` or `wifi` (CHECK). */
  network: text(),
  consentSignedAt: timestamp('consent_signed_at', TIMESTAMPTZ),
  incentiveMinor: bigint('incentive_minor', { mode: 'number' }),
  incentiveCurrency: text('incentive_currency'),
  incentivePaidAt: timestamp('incentive_paid_at', TIMESTAMPTZ),
});

/** One moderated session per participant; `sus_score` is generated from the ten answers. */
export const researchSessions = pgTable('research_sessions', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  studyId: uuid('study_id').notNull(),
  participantId: uuid('participant_id').notNull(),
  moderatorAdminId: uuid('moderator_admin_id'),
  appBuild: text('app_build'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull(),
  endedAt: timestamp('ended_at', TIMESTAMPTZ),
  /** Ten answers 1–5 (CHECK). */
  susResponses: smallint('sus_responses').array(),
  susScore: numeric('sus_score', { precision: 5, scale: 2 }).generatedAlwaysAs(
    sql`CASE WHEN sus_responses IS NULL THEN NULL ELSE ((sus_responses[1]-1) + (5-sus_responses[2]) + (sus_responses[3]-1) + (5-sus_responses[4]) + (sus_responses[5]-1) + (5-sus_responses[6]) + (sus_responses[7]-1) + (5-sus_responses[8]) + (sus_responses[9]-1) + (5-sus_responses[10])) * 2.5 END`,
  ),
  trustScore: smallint('trust_score'),
  comments: text(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  draft: jsonb().$type<Record<string, unknown>>(),
  /** TRX-090 (migration 0269): the promise stated back, and a spec explained unprompted. */
  promiseCheck: boolean('promise_check'),
  explainsSpec: boolean('explains_spec'),
});

export const taskOutcome = pgEnum('task_outcome_t', ['success', 'partial', 'fail', 'skipped']);

export const researchTaskResults = pgTable('research_task_results', {
  sessionId: uuid('session_id').notNull(),
  taskId: uuid('task_id').notNull(),
  outcome: taskOutcome().notNull(),
  criticalError: boolean('critical_error').notNull().default(false),
  timeOnTaskS: integer('time_on_task_s'),
  errorCount: smallint('error_count').notNull().default(0),
  notes: text(),
});

export const researchFindings = pgTable('research_findings', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  studyId: uuid('study_id').notNull(),
  theme: text().notNull(),
  /** `critical`, `major`, `minor` or `cosmetic` (CHECK). */
  severity: text().notNull(),
  mentionedBy: smallint('mentioned_by').notNull().default(1),
  screenCodes: text('screen_codes')
    .array()
    .notNull()
    .default(sql`'{}'`),
  /** `open`, `fixing`, `fixed` or `wont_fix` (CHECK). */
  status: text().notNull().default('open'),
  fixedInVersion: text('fixed_in_version'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  riskAcceptedBy: uuid('risk_accepted_by'),
  riskAcceptedAt: timestamp('risk_accepted_at', TIMESTAMPTZ),
  riskNote: text('risk_note'),
});

/** `v_research_summary` [SQL]: the A35 scorecard against the study's targets. */
export const researchSummary = pgView('v_research_summary', {
  studyId: uuid('study_id'),
  code: text(),
  sessions: bigint({ mode: 'number' }),
  meanSus: numeric('mean_sus'),
  targetSus: numeric('target_sus'),
  meanTrust: numeric('mean_trust'),
  targetTrust: numeric('target_trust'),
  taskSuccessRate: numeric('task_success_rate'),
  targetTaskSuccess: numeric('target_task_success'),
}).existing();
