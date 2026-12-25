import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CONFIG_PLATFORMS, MAINTENANCE_KINDS } from './config';
import { cursorPage, CursorQuerySchema } from './pagination';
import { boundedText } from './text';

/*
 * The admin config endpoints of MOD-02 (MOD-02-API-05; plan §4.1, rules 4–11; GAP-MOD02-18 to
 * GAP-MOD02-22, TRX-133): feature flags and their member overrides, remote config, app versions
 * and maintenance windows. Changes to flags, remote config and maintenance go through approval in
 * every environment (GAP-MOD02-18); turning a kill switch off and app versions do not.
 */

const approval = { reason: AdminReasonSchema, approver_id: z.uuid().optional() };
const KEY = /^[a-z0-9_.]{2,80}$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+$/;
export const APP_VERSION_PLATFORMS = ['ios', 'android'] as const;
export const REMOTE_VALUE_TYPES = ['int', 'number', 'bool', 'string', 'json'] as const;

/** The `rules` of a flag (TRX-128): every field optional, ANDed; unknown fields refused. */
export const FlagRulesSchema = z
  .object({
    platforms: z.array(z.enum(CONFIG_PLATFORMS)).min(1).optional(),
    countries: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .min(1)
      .optional(),
    roles: z
      .array(z.enum(['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER']))
      .min(1)
      .optional(),
    app_version: z
      .object({
        min: z.string().regex(SEMVER).optional(),
        max: z.string().regex(SEMVER).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .openapi('FlagRules');

// ---- Flags -----------------------------------------------------------------------------------

export const AdminFlagSchema = z
  .object({
    key: z.string(),
    description: z.string(),
    enabled: z.boolean(),
    rollout_percent: z.number().int(),
    rules: z.record(z.string(), z.unknown()),
    is_kill_switch: z.boolean(),
    overrides_count: z.number().int(),
    updated_by: z.uuid().nullable(),
    updated_at: z.string(),
  })
  .openapi('AdminFlag');
export const AdminFlagPageSchema = cursorPage(AdminFlagSchema).openapi('AdminFlagPage');

export const AdminFlagCreateSchema = z
  .object({
    key: z.string().regex(KEY),
    description: boundedText({ min: 1, max: 500 }),
    enabled: z.boolean(),
    rollout_percent: z.number().int().min(0).max(100),
    rules: FlagRulesSchema.default({}),
    /** Set on create only (GAP-MOD02-22). */
    is_kill_switch: z.boolean().default(false),
    ...approval,
  })
  .strict()
  .openapi('AdminFlagCreate');

/** At least one field. `enabled: false` alone on an enabled kill switch runs at once (rule 7). */
export const AdminFlagPatchSchema = z
  .object({
    description: boundedText({ min: 1, max: 500 }).optional(),
    enabled: z.boolean().optional(),
    rollout_percent: z.number().int().min(0).max(100).optional(),
    rules: FlagRulesSchema.optional(),
    ...approval,
  })
  .strict()
  .refine(
    (body) =>
      ['description', 'enabled', 'rollout_percent', 'rules'].some(
        (field) => body[field as keyof typeof body] !== undefined,
      ),
    { message: 'Name at least one field to change' },
  )
  .openapi('AdminFlagPatch');

export const AdminFlagOverrideSchema = z
  .object({
    flag_key: z.string(),
    user_id: z.uuid(),
    enabled: z.boolean(),
    reason: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi('AdminFlagOverride');
export const AdminFlagOverridePageSchema =
  cursorPage(AdminFlagOverrideSchema).openapi('AdminFlagOverridePage');
export const AdminFlagOverridePutSchema = z
  .object({ enabled: z.boolean(), reason: AdminReasonSchema })
  .strict()
  .openapi('AdminFlagOverridePut');
export const AdminReasonBodySchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminReasonBody');

/** The answer of a kill: the flag is off now, not through approval (rule 7). */
export const AdminFlagKilledSchema = AdminFlagSchema.openapi('AdminFlagKilled');

// ---- Remote config ---------------------------------------------------------------------------

export const AdminRemoteConfigSchema = z
  .object({
    key: z.string(),
    value: z.unknown(),
    value_type: z.enum(REMOTE_VALUE_TYPES),
    description: z.string(),
    is_public: z.boolean(),
    source_ref: z.string().nullable(),
    version: z.number().int(),
    permission_key: z.string(),
    min_value: z.number().nullable(),
    max_value: z.number().nullable(),
    unit: z.string().nullable(),
    group_key: z.string().nullable(),
    updated_by: z.uuid().nullable(),
    updated_at: z.string(),
  })
  .openapi('AdminRemoteConfig');
export const AdminRemoteConfigPageSchema =
  cursorPage(AdminRemoteConfigSchema).openapi('AdminRemoteConfigPage');
export const AdminRemoteConfigQuerySchema = CursorQuerySchema.extend({
  group: z.string().min(1).max(60).optional(),
});
/** The value only (GAP-MOD02-21): typed by the row's `value_type`, inside its range (rule 4). */
export const AdminRemoteConfigPutSchema = z
  .object({ value: z.unknown(), ...approval })
  .strict()
  .refine((body) => body.value !== undefined, { message: 'value is required', path: ['value'] })
  .openapi('AdminRemoteConfigPut');

// ---- App versions ----------------------------------------------------------------------------

export const AdminAppVersionSchema = z
  .object({
    id: z.uuid(),
    platform: z.enum(APP_VERSION_PLATFORMS),
    min_supported: z.string(),
    latest: z.string(),
    store_url: z.string(),
    release_notes_key: z.string().nullable(),
    runtime_version: z.string().nullable(),
    effective_at: z.string(),
    download_mb: z.number().nullable(),
    min_os_version: z.string().nullable(),
    created_by: z.uuid().nullable(),
    created_at: z.string(),
    /** The row in force now for its platform (rule 9). */
    is_current: z.boolean(),
  })
  .openapi('AdminAppVersion');
export const AdminAppVersionPageSchema =
  cursorPage(AdminAppVersionSchema).openapi('AdminAppVersionPage');

/**
 * The share of devices a version pair would leave behind (GAP-MOD02-20): devices of the platform
 * seen in the last 30 days, not revoked. Null shares when there are none.
 */
export const AppVersionPreviewSchema = z
  .object({
    platform: z.enum(APP_VERSION_PLATFORMS),
    min_supported: z.string(),
    latest: z.string(),
    window_days: z.number().int(),
    devices: z.number().int(),
    below_min_supported: z.number().int(),
    below_latest: z.number().int(),
    share_below_min_supported: z.number().nullable(),
    share_below_latest: z.number().nullable(),
  })
  .openapi('AppVersionPreview');
export const AppVersionPreviewQuerySchema = z.object({
  platform: z.enum(APP_VERSION_PLATFORMS),
  min_supported: z.string().regex(SEMVER),
  latest: z.string().regex(SEMVER),
});

export const AdminAppVersionCreateSchema = z
  .object({
    platform: z.enum(APP_VERSION_PLATFORMS),
    min_supported: z.string().regex(SEMVER),
    latest: z.string().regex(SEMVER),
    store_url: z.url().max(500),
    release_notes_key: z
      .string()
      .regex(/^[a-z0-9_.]+$/)
      .max(120)
      .optional(),
    runtime_version: boundedText({ min: 1, max: 40 }).optional(),
    effective_at: z.iso.datetime({ offset: true }).optional(),
    download_mb: z.number().positive().max(99999).optional(),
    min_os_version: boundedText({ min: 1, max: 20 }).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminAppVersionCreate');
export const AdminAppVersionCreatedSchema = z
  .object({ version: AdminAppVersionSchema, preview: AppVersionPreviewSchema })
  .openapi('AdminAppVersionCreated');

// ---- Maintenance -----------------------------------------------------------------------------

export const AdminMaintenanceSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(MAINTENANCE_KINDS),
    platforms: z.array(z.enum(CONFIG_PLATFORMS)),
    starts_at: z.string(),
    ends_at: z.string().nullable(),
    message_key: z.string(),
    status_page_url: z.string().nullable(),
    read_only: z.boolean(),
    approval_id: z.uuid().nullable(),
    created_by: z.uuid().nullable(),
    created_at: z.string(),
    cancelled_at: z.string().nullable(),
    /** Rule 11, for any platform of the window. */
    is_active: z.boolean(),
  })
  .openapi('AdminMaintenanceWindow');
export const AdminMaintenancePageSchema =
  cursorPage(AdminMaintenanceSchema).openapi('AdminMaintenancePage');
/**
 * P-1015 (TRX-791): the windows in force now, for the console header's banner. Only what members
 * already read from `GET /v1/config` (where, until when, read-only) and the id "End now" needs:
 * no reason, no creator, no approval.
 */
export const AdminMaintenanceLiveWindowSchema = z
  .object({
    id: z.uuid(),
    platforms: z.array(z.enum(CONFIG_PLATFORMS)),
    ends_at: z.string().nullable(),
    read_only: z.boolean(),
  })
  .strict()
  .openapi('AdminMaintenanceLiveWindow');
export const AdminMaintenanceLiveSchema = z
  .object({ items: z.array(AdminMaintenanceLiveWindowSchema) })
  .strict()
  .openapi('AdminMaintenanceLive');
export const AdminMaintenanceCreateSchema = z
  .object({
    kind: z.enum(MAINTENANCE_KINDS),
    platforms: z.array(z.enum(CONFIG_PLATFORMS)).min(1).max(3),
    starts_at: z.iso.datetime({ offset: true }),
    ends_at: z.iso.datetime({ offset: true }).optional(),
    message_key: z
      .string()
      .regex(/^[a-z0-9_.]+$/)
      .max(120),
    status_page_url: z.url().max(500).optional(),
    read_only: z.boolean().default(false),
    ...approval,
  })
  .strict()
  .refine((body) => new Set(body.platforms).size === body.platforms.length, {
    message: 'Each platform once',
    path: ['platforms'],
  })
  .refine((body) => !body.ends_at || Date.parse(body.ends_at) > Date.parse(body.starts_at), {
    message: 'ends_at must be after starts_at',
    path: ['ends_at'],
  })
  .openapi('AdminMaintenanceCreate');
