import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { TIMESTAMPTZ } from './types';

// Schema section 18 (platform config); the MOD-02 tables (MOD-02-DB-01, MOD-02 plan §3.1). Constraints, indexes and foreign keys are owned by the
// SQL migrations; models carry only what queries need: names, types, nullability, defaults.

/** Admin-tunable values (daily caps, intro window, ...). Public ones are served by GET /v1/config. */
export const remoteConfig = pgTable('remote_config', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  valueType: text('value_type').$type<'int' | 'number' | 'bool' | 'string' | 'json'>().notNull(),
  description: text().notNull(),
  isPublic: boolean('is_public').notNull().default(false),
  sourceRef: text('source_ref'),
  version: integer().notNull().default(1),
  approvalId: uuid('approval_id'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  permissionKey: text('permission_key').notNull().default('config.remote'),
  minValue: numeric('min_value'),
  maxValue: numeric('max_value'),
  unit: text(),
  groupKey: text('group_key'),
});

/** Feature flags and kill switches (offers.enabled, calls.enabled, ...). */
export const featureFlags = pgTable('feature_flags', {
  key: text().primaryKey(),
  description: text().notNull(),
  enabled: boolean().notNull().default(false),
  rolloutPercent: smallint('rollout_percent').notNull().default(0),
  rules: jsonb().notNull().default({}),
  isKillSwitch: boolean('is_kill_switch').notNull().default(false),
  approvalId: uuid('approval_id'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * Rate-limit policies [TR §13.3]: 15 seeded rows, loaded by the API at start and on change.
 * Production changes need an approved `security.rate_limits` approval (enforce_config_approval).
 */
export const rateLimitPolicies = pgTable('rate_limit_policies', {
  key: text().primaryKey(),
  scope: text()
    .$type<'ip' | 'device' | 'account' | 'phone' | 'email' | 'account_ip' | 'country' | 'global'>()
    .notNull(),
  maxRequests: integer('max_requests').notNull(),
  windowSeconds: integer('window_seconds').notNull(),
  lockoutSeconds: integer('lockout_seconds'),
  algorithm: text()
    .$type<'sliding_window' | 'token_bucket' | 'fixed_window'>()
    .notNull()
    .default('sliding_window'),
  appliesTo: text('applies_to').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  /** P-1050 (TRX-826; 0308): refuse when the limiter cannot answer. */
  failClosed: boolean('fail_closed').notNull().default(false),
  description: text().notNull(),
  approvalId: uuid('approval_id'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Enum `platform_t`. `app_versions` allows only `ios` and `android` (CHECK). */
export const platform = pgEnum('platform_t', ['ios', 'android', 'web']);

/** Enum `maintenance_kind_t`: what a maintenance window shows (OB1, the web banner). */
export const maintenanceKind = pgEnum('maintenance_kind_t', [
  'required_update',
  'recommended_update',
  'maintenance',
  'offline_banner',
]);

/** A flag forced on or off for one member; cascades with the member and the flag. */
export const featureFlagOverrides = pgTable(
  'feature_flag_overrides',
  {
    flagKey: text('flag_key').notNull(),
    userId: uuid('user_id').notNull(),
    enabled: boolean().notNull(),
    reason: text(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.flagKey, table.userId] })],
);

/** Store versions per platform (semver CHECK): the version gate of `GET /v1/config`. No seed. */
export const appVersions = pgTable('app_versions', {
  id: uuid().primaryKey().default(sql`uuid_v7()`),
  platform: platform().$type<'ios' | 'android'>().notNull(),
  minSupported: text('min_supported').notNull(),
  latest: text().notNull(),
  storeUrl: text('store_url').notNull(),
  releaseNotesKey: text('release_notes_key'),
  runtimeVersion: text('runtime_version'),
  effectiveAt: timestamp('effective_at', TIMESTAMPTZ).notNull().defaultNow(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  downloadMb: numeric('download_mb'),
  minOsVersion: text('min_os_version'),
});

/** Maintenance and update windows per platform; `cancelled_at` ends one early. No seed. */
export const maintenanceWindows = pgTable('maintenance_windows', {
  id: uuid().primaryKey().default(sql`uuid_v7()`),
  kind: maintenanceKind().notNull().default('maintenance'),
  platforms: platform()
    .array()
    .notNull()
    .default(sql`'{ios,android,web}'::platform_t[]`),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ),
  messageKey: text('message_key').notNull(),
  statusPageUrl: text('status_page_url'),
  readOnly: boolean('read_only').notNull().default(false),
  approvalId: uuid('approval_id'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  cancelledAt: timestamp('cancelled_at', TIMESTAMPTZ),
});

/** The vendors `vendor_settings` allows (CHECK; `stripe` is legacy). */
export type Vendor =
  | 'termii'
  | 'twilio'
  | 'whatsapp'
  | 'resend'
  | 'expo_push'
  | 'flutterwave'
  | 'stripe'
  | 'revenuecat'
  | 'liveness'
  | 'daily'
  | 'google_places'
  | 'carrier'
  | 'posthog'
  | 'cloudflare';

/** `vendor_health_checks` also takes the worker's Redis probe (migration 0325, P-1096). */
export type HealthCheckVendor = Vendor | 'redis';

/**
 * One row per vendor. `settings` never holds a secret (CHECK `jsonb_has_secret_keys`); the secret
 * itself is only referenced (`secret_ref`, `vault://…` or an AWS Secrets Manager ARN).
 */
export const vendorSettings = pgTable('vendor_settings', {
  vendor: text().$type<Vendor>().primaryKey(),
  settings: jsonb().notNull().default({}),
  secretRef: text('secret_ref'),
  secretVersion: text('secret_version'),
  secretLast4: text('secret_last4'),
  lastRotatedAt: timestamp('last_rotated_at', TIMESTAMPTZ),
  rotationDueAt: timestamp('rotation_due_at', TIMESTAMPTZ),
  webhookUrl: text('webhook_url'),
  approvalId: uuid('approval_id'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Vendor probe results (`vendor.health`, MOD-02-WRK-01); kept 30 days [DD §13]. */
export const vendorHealthChecks = pgTable('vendor_health_checks', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  vendor: text().$type<HealthCheckVendor>().notNull(),
  checkedAt: timestamp('checked_at', TIMESTAMPTZ).notNull().defaultNow(),
  ok: boolean().notNull(),
  latencyMs: integer('latency_ms'),
  detail: text(),
});

/** The job catalogue of the Jobs page; a destructive job never allows run-now (CHECK). */
export const workerJobs = pgTable('worker_jobs', {
  name: text().primaryKey(),
  schedule: text().notNull(),
  description: text().notNull(),
  module: text(),
  runNowAllowed: boolean('run_now_allowed').notNull().default(false),
  isDestructive: boolean('is_destructive').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  sourceRef: text('source_ref'),
  cron: text(),
  /** P-1334 (0358, GAP-MOD00-32): retries after the first attempt; default 2. */
  retryLimit: smallint('retry_limit').notNull().default(2),
  /** P-1334 (0358): the first retry's delay in seconds, doubled by backoff; default 1. */
  retryDelaySeconds: integer('retry_delay_seconds').notNull().default(1),
});

/**
 * "Run now" and "Retry" from the Jobs page, carried out by the worker (migration 0020,
 * GAP-MOD02-24): the API writes a pending row, the worker sets the outcome.
 */
export const jobRunRequests = pgTable('job_run_requests', {
  id: uuid().primaryKey().default(sql`uuid_v7()`),
  jobName: text('job_name').notNull(),
  kind: text().$type<'run' | 'retry'>().notNull(),
  sourceJobId: uuid('source_job_id'),
  status: text().$type<'pending' | 'sent' | 'refused' | 'failed'>().notNull().default('pending'),
  requestedBy: uuid('requested_by').notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  handledAt: timestamp('handled_at', TIMESTAMPTZ),
  sentJobId: uuid('sent_job_id'),
  detail: text(),
  /** A run's parameters, per job (migration 0040, TRX-181); null for most jobs and every retry. */
  params: jsonb().$type<Record<string, unknown>>(),
});

/** The keys `site_settings` allows (CHECK). */
export type SiteSettingKey =
  | 'navigation'
  | 'socials'
  | 'app'
  | 'markets_default_order'
  | 'banner'
  | 'maintenance'
  | 'offline_message'
  | 'consent'
  | 'locales'
  | 'company_facts'
  | 'support_reply_times'
  | 'emergency_numbers'
  | 'feature_flags'
  | 'analytics'
  | 'contacts'
  | 'family';

/** Website settings. MOD-02 reads them (`GET /public/v1/config`); A28 (MOD-15) edits them. */
export const siteSettings = pgTable('site_settings', {
  key: text().$type<SiteSettingKey>().primaryKey(),
  value: jsonb().notNull(),
  version: integer().notNull().default(1),
  approvalId: uuid('approval_id'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});
