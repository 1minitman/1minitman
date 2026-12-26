import { z } from '@hono/zod-openapi';
import { AdminApprovalAcceptedSchema, AdminReasonSchema } from './admin';
import { AdminLanguageSchema } from './catalogues';
import { cursorPage, CursorQuerySchema } from './pagination';
import { APP_LOCALES } from './primitives';
import { boundedText } from './text';

/*
 * The platform admin endpoints of MOD-02 (MOD-02-API-06; plan §4.1, rules 15–17, 23;
 * GAP-MOD02-24 to GAP-MOD02-29, TRX-136): rate limits, markets (countries and cities), vendors and
 * the secret-rotation request, webhook health and the jobs page. Rate limits, vendors and markets
 * change through approval; jobs are run and retried by the worker on a request row.
 */

const approval = { reason: AdminReasonSchema, approver_id: z.uuid().optional() };
const atLeastOne = (body: Record<string, unknown>) =>
  Object.keys(body).some((key) => key !== 'reason' && key !== 'approver_id');
const NAME_KEY = /^[a-z0-9_.]{2,120}$/;

// ---- Rate limits -----------------------------------------------------------------------------

export const RATE_LIMIT_SCOPES = [
  'ip',
  'device',
  'account',
  'phone',
  'email',
  'account_ip',
  // P-1049 (TRX-825; 0307).
  'country',
  'global',
] as const;
export const RATE_LIMIT_ALGORITHMS = ['sliding_window', 'token_bucket', 'fixed_window'] as const;

export const AdminRateLimitSchema = z
  .object({
    key: z.string(),
    scope: z.enum(RATE_LIMIT_SCOPES),
    max_requests: z.number().int(),
    window_seconds: z.number().int(),
    lockout_seconds: z.number().int().nullable(),
    algorithm: z.enum(RATE_LIMIT_ALGORITHMS),
    applies_to: z.string(),
    is_active: z.boolean(),
    /** P-1050 (TRX-826): refuse (503) when the limiter cannot answer; else the request passes. */
    fail_closed: z.boolean(),
    description: z.string(),
    approval_id: z.uuid().nullable(),
    updated_by: z.uuid().nullable(),
    updated_at: z.string(),
  })
  .openapi('AdminRateLimit');
export const AdminRateLimitPageSchema =
  cursorPage(AdminRateLimitSchema).openapi('AdminRateLimitPage');

/** GAP-MOD02-26: the numbers and the switch; key, scope, algorithm and target stay fixed. */
export const AdminRateLimitPatchSchema = z
  .object({
    max_requests: z.number().int().min(1).max(1_000_000).optional(),
    window_seconds: z.number().int().min(1).max(31_536_000).optional(),
    lockout_seconds: z.number().int().min(1).max(31_536_000).nullable().optional(),
    is_active: z.boolean().optional(),
    fail_closed: z.boolean().optional(),
    ...approval,
  })
  .strict()
  .refine(atLeastOne, { message: 'change at least one field' })
  .openapi('AdminRateLimitPatch');

// ---- Markets ---------------------------------------------------------------------------------

export const MARKET_STATUSES = ['live', 'beta', 'waitlist'] as const;
export const DEFAULT_MARKET_STATUSES = ['beta', 'waitlist'] as const;

export const AdminCountrySchema = z
  .object({
    iso2: z.string(),
    name_key: z.string(),
    dial_code: z.string(),
    emergency_number: z.string().nullable(),
    emergency_number_verified_by: z.uuid().nullable(),
    emergency_number_verified_at: z.string().nullable(),
    is_launch_market: z.boolean(),
    allows_international: z.boolean(),
    default_locale: z.enum(APP_LOCALES),
    timezone_default: z.string(),
    default_market_status: z.enum(DEFAULT_MARKET_STATUSES).nullable(),
    approval_id: z.uuid().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi('AdminCountry');
export const AdminCountryPageSchema = cursorPage(AdminCountrySchema).openapi('AdminCountryPage');

const countryFields = {
  name_key: z.string().regex(NAME_KEY),
  dial_code: z.string().regex(/^\+[0-9]{1,4}$/),
  emergency_number: z
    .string()
    .regex(/^[0-9]{2,6}$/)
    .nullable(),
  is_launch_market: z.boolean(),
  allows_international: z.boolean(),
  default_locale: z.enum(APP_LOCALES),
  timezone_default: z.string().min(3).max(64),
  default_market_status: z.enum(DEFAULT_MARKET_STATUSES).nullable(),
};

export const AdminCountryCreateSchema = z
  .object({
    iso2: z.string().regex(/^[A-Z]{2}$/),
    ...countryFields,
    emergency_number: countryFields.emergency_number.default(null),
    default_market_status: countryFields.default_market_status.default(null),
    ...approval,
  })
  .strict()
  .openapi('AdminCountryCreate');

/**
 * GAP-MOD02-29: `iso2` never changes. `verify_emergency_number` records the requester and the
 * time of execution; a new `emergency_number` clears the old verification unless verified with it.
 */
export const AdminCountryPatchSchema = z
  .object(countryFields)
  .partial()
  .extend({ verify_emergency_number: z.literal(true).optional(), ...approval })
  .strict()
  .refine(atLeastOne, { message: 'change at least one field' })
  .openapi('AdminCountryPatch');

export const AdminCitySchema = z
  .object({
    id: z.number().int(),
    country: z.string(),
    name: z.string(),
    ascii_name: z.string(),
    admin_area: z.string().nullable(),
    latitude: z.number(),
    longitude: z.number(),
    timezone: z.string(),
    is_popular: z.boolean(),
    market_status: z.enum(MARKET_STATUSES).nullable(),
    launch_note_key: z.string().nullable(),
    display_order: z.number().int().nullable(),
    stats: z.record(z.string(), z.unknown()).nullable(),
    approval_id: z.uuid().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi('AdminCity');
export const AdminCityPageSchema = cursorPage(AdminCitySchema).openapi('AdminCityPage');
export const AdminCityQuerySchema = CursorQuerySchema.extend({
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  market_status: z.enum(MARKET_STATUSES).optional(),
});

const cityFields = {
  name: boundedText({ min: 1, max: 80 }),
  ascii_name: z.string().min(1).max(80),
  admin_area: z.string().min(1).max(120).nullable(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timezone: z.string().min(3).max(64),
  is_popular: z.boolean(),
  market_status: z.enum(MARKET_STATUSES).nullable(),
  launch_note_key: z.string().regex(NAME_KEY).nullable(),
  display_order: z.number().int().min(0).max(32_767).nullable(),
};

export const AdminCityCreateSchema = z
  .object({
    country: z.string().regex(/^[A-Z]{2}$/),
    ...cityFields,
    admin_area: cityFields.admin_area.default(null),
    is_popular: cityFields.is_popular.default(false),
    market_status: cityFields.market_status.default(null),
    launch_note_key: cityFields.launch_note_key.default(null),
    display_order: cityFields.display_order.default(null),
    ...approval,
  })
  .strict()
  .openapi('AdminCityCreate');

/** GAP-MOD02-29: the country of a city never changes; `stats` is not edited here. */
export const AdminCityPatchSchema = z
  .object(cityFields)
  .partial()
  .extend(approval)
  .strict()
  .refine(atLeastOne, { message: 'change at least one field' })
  .refine((body) => (body.latitude === undefined) === (body.longitude === undefined), {
    message: 'latitude and longitude change together',
    path: ['longitude'],
  })
  .openapi('AdminCityPatch');

/** Rule 23: the approval request, with warnings the admin sees before it is approved. */
export const AdminMarketAcceptedSchema = AdminApprovalAcceptedSchema.extend({
  warnings: z.array(
    z.object({ code: z.literal('emergency_number_unverified'), detail: z.string() }),
  ),
}).openapi('AdminMarketAccepted');

/*
 * Languages under markets (MOD-02-API-06-followup-languages; GAP-MOD02-30, TRX-027): the same
 * resource as `/catalogues/languages`. Here only `is_app_locale` changes, through approval;
 * a new language and its other fields belong to the catalogue (`catalogues.manage`).
 */
export const AdminMarketLanguageListSchema = z
  .object({ items: z.array(AdminLanguageSchema) })
  .openapi('AdminMarketLanguageList');

export const AdminMarketLanguagePatchSchema = z
  .object({ is_app_locale: z.boolean(), ...approval })
  .strict()
  .openapi('AdminMarketLanguagePatch');

// ---- Vendors ---------------------------------------------------------------------------------

export const VENDORS = [
  'termii',
  'twilio',
  'whatsapp',
  'resend',
  'expo_push',
  'flutterwave',
  'stripe',
  'revenuecat',
  'liveness',
  'daily',
  'google_places',
  'carrier',
  'posthog',
  'cloudflare',
] as const;

export const VendorHealthSchema = z
  .object({
    status: z.enum(['ok', 'failing', 'not_monitored']),
    last_checked_at: z.string().nullable(),
    latency_ms: z.number().int().nullable(),
    checks_24h: z.number().int(),
    ok_rate_24h: z.number().nullable(),
  })
  .openapi('VendorHealth');

/** GAP-MOD02-27: settings and secret metadata only; never the secret, never `secret_ref`. */
export const AdminVendorSchema = z
  .object({
    vendor: z.enum(VENDORS),
    settings: z.record(z.string(), z.unknown()),
    secret_version: z.string().nullable(),
    secret_last4: z.string().nullable(),
    last_rotated_at: z.string().nullable(),
    rotation_due_at: z.string().nullable(),
    webhook_url: z.string().nullable(),
    approval_id: z.uuid().nullable(),
    updated_by: z.uuid().nullable(),
    updated_at: z.string(),
    health: VendorHealthSchema,
  })
  .openapi('AdminVendor');
export const AdminVendorPageSchema = cursorPage(AdminVendorSchema).openapi('AdminVendorPage');

export const AdminVendorPatchSchema = z
  .object({
    /** The whole object, replacing the old one; secret-like keys are refused (rule 16). */
    settings: z.record(z.string(), z.unknown()).optional(),
    webhook_url: z
      .url({ protocol: /^https$/ })
      .max(500)
      .nullable()
      .optional(),
    ...approval,
  })
  .strict()
  .refine(atLeastOne, { message: 'change at least one field' })
  .openapi('AdminVendorPatch');

/** GAP-MOD02-25: a request only; no secret goes in or out. */
export const AdminVendorRotateSchema = z
  .object({ ...approval })
  .strict()
  .openapi('AdminVendorRotate');

// ---- Webhook health --------------------------------------------------------------------------

export const WEBHOOK_PROVIDERS = [
  'flutterwave',
  'stripe',
  'revenuecat',
  'app_store',
  'google_play',
  'liveness',
  'termii',
  'twilio',
  'whatsapp',
  'resend',
  'daily',
  'carrier',
] as const;

export const AdminWebhookHealthSchema = z
  .object({
    window_hours: z.literal(24),
    providers: z.array(
      z.object({
        provider: z.enum(WEBHOOK_PROVIDERS),
        received: z.number().int(),
        processed: z.number().int(),
        failed: z.number().int(),
        oldest_unprocessed_at: z.string().nullable(),
        last_signature_failure_at: z.string().nullable(),
      }),
    ),
  })
  .openapi('AdminWebhookHealth');

// ---- Jobs ------------------------------------------------------------------------------------

export const JOB_RUN_STATES = [
  'created',
  'retry',
  'active',
  'completed',
  'cancelled',
  'failed',
] as const;

export const AdminJobRunSchema = z
  .object({
    id: z.uuid(),
    state: z.enum(JOB_RUN_STATES),
    created_on: z.string(),
    started_on: z.string().nullable(),
    completed_on: z.string().nullable(),
    duration_ms: z.number().int().nullable(),
    retry_count: z.number().int(),
    /** The failure message only, at most 500 characters; never the stack or the job's data. */
    error: z.string().nullable(),
  })
  .openapi('AdminJobRun');
export const AdminJobRunPageSchema = cursorPage(AdminJobRunSchema).openapi('AdminJobRunPage');

export const AdminJobRunRequestSchema = z
  .object({
    id: z.uuid(),
    job_name: z.string(),
    kind: z.enum(['run', 'retry']),
    source_job_id: z.uuid().nullable(),
    status: z.enum(['pending', 'sent', 'refused', 'failed']),
    requested_by: z.uuid(),
    created_at: z.string(),
    handled_at: z.string().nullable(),
    sent_job_id: z.uuid().nullable(),
    detail: z.string().nullable(),
  })
  .openapi('AdminJobRunRequest');

export const AdminJobSchema = z
  .object({
    name: z.string(),
    schedule: z.string(),
    cron: z.string().nullable(),
    description: z.string(),
    module: z.string().nullable(),
    run_now_allowed: z.boolean(),
    is_destructive: z.boolean(),
    is_active: z.boolean(),
    /** False when the queue cannot be read (no worker has started yet): runs are unknown. */
    runs_available: z.boolean(),
    last_run: AdminJobRunSchema.nullable(),
    counts_24h: z.record(z.enum(JOB_RUN_STATES), z.number().int()),
    pending_request: AdminJobRunRequestSchema.nullable(),
  })
  .openapi('AdminJob');
export const AdminJobPageSchema = cursorPage(AdminJobSchema).openapi('AdminJobPage');

export const AdminJobRunBodySchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminJobRunBody');
