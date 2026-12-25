import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminAppVersionCreatedSchema,
  AdminAppVersionCreateSchema,
  AdminAppVersionPageSchema,
  AdminFlagCreateSchema,
  AdminFlagKilledSchema,
  AdminFlagOverridePageSchema,
  AdminFlagOverridePutSchema,
  AdminFlagOverrideSchema,
  AdminFlagPageSchema,
  AdminFlagPatchSchema,
  AdminFlagSchema,
  AdminMaintenanceCreateSchema,
  AdminMaintenanceLiveSchema,
  AdminMaintenancePageSchema,
  AdminMaintenanceSchema,
  AdminReasonBodySchema,
  AdminRemoteConfigPageSchema,
  AdminRemoteConfigPutSchema,
  AdminRemoteConfigQuerySchema,
  AdminRemoteConfigSchema,
  AppVersionPreviewQuerySchema,
  AppVersionPreviewSchema,
} from '../schemas/config-admin';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import { CursorQuerySchema } from '../schemas/pagination';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin config (MOD-02-API-05; plan §4.1, rules 4–11; GAP-MOD02-18 to GAP-MOD02-22, TRX-133).
// Every write takes an `Idempotency-Key` and a reason. Changes to flags, remote config and
// maintenance windows are approval requests in every environment (202); in production the
// database also refuses an unapproved flag or remote-config write (rule 5).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const IF_MATCH_PROBLEMS = ['precondition_required', 'precondition_failed'] as const;
const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: body(AdminApprovalAcceptedSchema),
  },
};
const common = (tag: string, permission: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const writeHeaders = IdempotencyHeadersSchema;
const writeIfMatchHeaders = IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape);
const flagKey = z.object({ key: z.string().min(2).max(80) });
const overrideParams = flagKey.extend({ user_id: z.uuid() });

// ---- Flags -----------------------------------------------------------------------------------

const FLAGS = 'Admin config: flags';

export const adminFlagListRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'get',
  path: '/config/flags',
  summary: 'Feature flags',
  description: 'Every flag by key, with the number of member overrides.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of flags.', content: body(AdminFlagPageSchema) },
  },
});

export const adminFlagGetRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'get',
  path: '/config/flags/{key}',
  summary: 'One feature flag',
  description: 'The flag, with its `ETag` (its `updated_at`) for `If-Match`.',
  request: { params: flagKey },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The flag.', content: body(AdminFlagSchema) },
  },
});

export const adminFlagCreateRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'post',
  path: '/config/flags',
  summary: 'Add a feature flag (approval)',
  description:
    'Always an approval request (GAP-MOD02-18). The key is immutable; `is_kill_switch` is set here only (GAP-MOD02-22). A key in use is 409.',
  request: { headers: writeHeaders, body: json(AdminFlagCreateSchema) },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'duplicate'), ...accepted },
});

export const adminFlagPatchRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'patch',
  path: '/config/flags/{key}',
  summary: 'Change a feature flag',
  description:
    'An approval request (202), except `enabled: false` alone on an enabled kill switch: that runs at once (200), notifies the super admins and leaves them a review item (rule 7, GAP-MOD02-19). Turning a kill switch on follows the approval rule.',
  request: { params: flagKey, headers: writeIfMatchHeaders, body: json(AdminFlagPatchSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'The kill switch is off.', content: body(AdminFlagKilledSchema) },
    ...accepted,
  },
});

export const adminFlagOverrideListRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'get',
  path: '/config/flags/{key}/overrides',
  summary: "A flag's member overrides",
  description: 'By member id (GAP-MOD02-22).',
  request: { params: flagKey, query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'One page of overrides.', content: body(AdminFlagOverridePageSchema) },
  },
});

export const adminFlagOverridePutRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'put',
  path: '/config/flags/{key}/overrides/{user_id}',
  summary: 'Set a member override',
  description:
    'Creates or replaces the override. It never turns an off kill switch on for the member (TRX-128).',
  request: {
    params: overrideParams,
    headers: writeHeaders,
    body: json(AdminFlagOverridePutSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found'),
    200: { description: 'The override.', content: body(AdminFlagOverrideSchema) },
  },
});

export const adminFlagOverrideDeleteRoute = createRoute({
  ...common(FLAGS, 'config.flags'),
  method: 'delete',
  path: '/config/flags/{key}/overrides/{user_id}',
  summary: 'Remove a member override',
  description: 'The member follows the flag again (GAP-MOD02-22).',
  request: { params: overrideParams, headers: writeHeaders, body: json(AdminReasonBodySchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found'),
    204: { description: 'Removed.' },
  },
});

// ---- Remote config ---------------------------------------------------------------------------

const REMOTE = 'Admin config: remote config';

export const adminRemoteConfigListRoute = createRoute({
  ...common(REMOTE, 'config.remote'),
  method: 'get',
  path: '/config/remote',
  summary: 'Remote config',
  description: 'Every key by key; `group` filters by `group_key`.',
  request: { query: AdminRemoteConfigQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of keys.', content: body(AdminRemoteConfigPageSchema) },
  },
});

export const adminRemoteConfigGetRoute = createRoute({
  ...common(REMOTE, 'config.remote'),
  method: 'get',
  path: '/config/remote/{key}',
  summary: 'One remote-config key',
  description: 'The key, with its `ETag` (its `version`) for `If-Match`.',
  request: { params: flagKey },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The key.', content: body(AdminRemoteConfigSchema) },
  },
});

export const adminRemoteConfigPutRoute = createRoute({
  ...common(REMOTE, 'config.remote'),
  method: 'put',
  path: '/config/remote/{key}',
  summary: 'Change a remote-config value (approval)',
  description:
    "The value only (GAP-MOD02-21), typed by `value_type` and inside `min_value`–`max_value` (rule 4). An approval request under the row's own `permission_key` (rule 6): `config.remote` for most keys. Approved, the version goes up by one.",
  request: {
    params: flagKey,
    headers: writeIfMatchHeaders,
    body: json(AdminRemoteConfigPutSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found'),
    ...accepted,
  },
});

// ---- App versions ----------------------------------------------------------------------------

const VERSIONS = 'Admin config: app versions';

export const adminAppVersionListRoute = createRoute({
  ...common(VERSIONS, 'config.app_versions'),
  method: 'get',
  path: '/config/app-versions',
  summary: 'App versions',
  description:
    'Newest `effective_at` first; `is_current` marks the row in force per platform (rule 9).',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of rows.', content: body(AdminAppVersionPageSchema) },
  },
});

export const adminAppVersionPreviewRoute = createRoute({
  ...common(VERSIONS, 'config.app_versions'),
  method: 'get',
  path: '/config/app-versions/preview',
  summary: 'Devices a version pair would leave behind',
  description:
    'Devices of the platform seen in the last 30 days, not revoked (GAP-MOD02-20). Shares are null when there are none.',
  request: { query: AppVersionPreviewQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'The preview.', content: body(AppVersionPreviewSchema) },
  },
});

export const adminAppVersionCreateRoute = createRoute({
  ...common(VERSIONS, 'config.app_versions'),
  method: 'post',
  path: '/config/app-versions',
  summary: 'Add an app-version row',
  description:
    'Append-only; no approval. `latest` is at least `min_supported` (rule 9). The answer carries the device preview.',
  request: { headers: writeHeaders, body: json(AdminAppVersionCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: {
      description: 'The new row and its preview.',
      content: body(AdminAppVersionCreatedSchema),
    },
  },
});

// ---- Maintenance -----------------------------------------------------------------------------

const MAINTENANCE = 'Admin config: maintenance';
const windowId = z.object({ id: z.uuid() });

export const adminMaintenanceListRoute = createRoute({
  ...common(MAINTENANCE, 'config.maintenance'),
  method: 'get',
  path: '/config/maintenance',
  summary: 'Maintenance windows',
  description: 'Latest `starts_at` first; `is_active` follows rule 11.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of windows.', content: body(AdminMaintenancePageSchema) },
  },
});

/**
 * P-1015 (TRX-791): the console header's banner reads the windows in force with the session only,
 * so it keeps working when the step-up window of `config.maintenance` has lapsed. It answers only
 * what members already read from `GET /v1/config`, plus the id "End now" needs.
 */
export const adminMaintenanceLiveRoute = createRoute({
  tags: [MAINTENANCE],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/config/maintenance/live',
  summary: 'Maintenance windows in force now',
  description:
    'The windows in force now (rule 11), newest start first: id, platforms, `ends_at` and `read_only` only. Any signed-in admin; no permission and no fresh check, as the same facts are public in `GET /v1/config`.',
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    200: { description: 'The windows in force.', content: body(AdminMaintenanceLiveSchema) },
  },
});

export const adminMaintenanceCreateRoute = createRoute({
  ...common(MAINTENANCE, 'config.maintenance'),
  method: 'post',
  path: '/config/maintenance',
  summary: 'Schedule a maintenance window (approval)',
  description:
    'An approval request (TRX-028): the window is created when approved, with the approval in `approval_id`. `ends_at`, when given, is after `starts_at` and in the future.',
  request: { headers: writeHeaders, body: json(AdminMaintenanceCreateSchema) },
  responses: { ...problemResponses(...WRITE_PROBLEMS), ...accepted },
});

export const adminMaintenanceCancelRoute = createRoute({
  ...common(MAINTENANCE, 'config.maintenance'),
  method: 'post',
  path: '/config/maintenance/{id}/cancel',
  summary: 'End a maintenance window',
  description:
    'Sets `cancelled_at`, at once: ending needs no approval (TRX-028). A window already cancelled or over is 409.',
  request: { params: windowId, headers: writeHeaders, body: json(AdminReasonBodySchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'The window, ended.', content: body(AdminMaintenanceSchema) },
  },
});
