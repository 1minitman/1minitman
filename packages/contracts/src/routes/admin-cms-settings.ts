import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminCmsRedirectCreateSchema,
  AdminCmsRedirectDeleteSchema,
  AdminCmsRedirectListQuerySchema,
  AdminCmsRedirectPageSchema,
  AdminCmsRedirectPatchSchema,
  AdminCmsRedirectSchema,
  AdminCmsSettingListSchema,
  AdminCmsSettingPutSchema,
  AdminCmsSettingSchema,
} from '../schemas/admin-cms-settings';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A28 site settings and redirects (MOD-15-API-04, P-0579; TRX-364; plan §4.1, rules 13–14), all
// under `site_settings.manage`. A settings value is checked against its key's schema (TRX-355);
// `maintenance` and `emergency_numbers` change through approval (202), a second request while one
// is pending is 409 `already_requested`. A redirect never chains (409 `illegal_state`) and goes
// to a path on the site or to an allowed https host (TRX-364), else 422.

const TAG = ['Admin CMS'];
const PERMISSION = 'site_settings.manage';
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'validation'] as const;
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const EDIT_PROBLEMS = [
  ...WRITE_PROBLEMS,
  'not_found',
  'illegal_state',
  'precondition_required',
  'precondition_failed',
] as const satisfies readonly ProblemCode[];
const common = { tags: TAG, security: ADMIN_SESSION_SECURITY, [RATE_LIMIT_POLICY_EXTENSION]: null };
const editHeaders = IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape);

export const adminCmsSettingsListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/settings',
  summary: 'Site settings',
  description:
    'Every key with its value, version, `etag`, whether it needs approval and any pending request.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The settings.',
      content: { 'application/json': { schema: AdminCmsSettingListSchema } },
    },
  },
});

export const adminCmsSettingPutRoute = createRoute({
  ...common,
  method: 'put',
  path: '/cms/settings/{key}',
  summary: 'Change a site setting',
  description:
    "The whole value, checked against the key's schema. `maintenance` and `emergency_numbers` go to a second admin (202); `emergency_numbers` entries hold the website's text only (`country`, `service`, `notes`), and a `number` or its verification is 422: `countries` holds the number (rule 14, TRX-1204). A key with no defined shape (GAP-MOD15-20) is 422.",
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: {
    params: z.object({ key: z.string().min(1).max(40) }),
    headers: editHeaders,
    body: json(AdminCmsSettingPutSchema),
  },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS, 'already_requested'),
    200: {
      description: 'The setting, with its new `ETag`.',
      content: { 'application/json': { schema: AdminCmsSettingSchema } },
    },
    202: {
      description: 'Sent for approval; nothing has changed yet.',
      content: { 'application/json': { schema: AdminApprovalAcceptedSchema } },
    },
  },
});

const id = z.object({ id: z.uuid() });
const redirectContent = { 'application/json': { schema: AdminCmsRedirectSchema } };

export const adminCmsRedirectListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/redirects',
  summary: 'Redirects',
  description: 'Newest first, filtered by source or a path prefix.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { query: AdminCmsRedirectListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The redirects.',
      content: { 'application/json': { schema: AdminCmsRedirectPageSchema } },
    },
  },
});

export const adminCmsRedirectCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/redirects',
  summary: 'Create a redirect',
  description:
    'From a path on the site to a path or an allowed https URL (301, 302), or gone (410, no target). A path already redirected is 409 `duplicate`; a chain is 409 `illegal_state`.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminCmsRedirectCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'illegal_state'),
    201: { description: 'The redirect, with its `ETag`.', content: redirectContent },
  },
});

export const adminCmsRedirectPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/cms/redirects/{id}',
  summary: 'Change a redirect',
  description: 'Its target, code, locale or expiry, under the rules of a create.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { params: id, headers: editHeaders, body: json(AdminCmsRedirectPatchSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: { description: 'The redirect, with its new `ETag`.', content: redirectContent },
  },
});

export const adminCmsRedirectDeleteRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/cms/redirects/{id}',
  summary: 'Delete a redirect',
  description: 'The path then answers as the site does without it.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { params: id, headers: editHeaders, body: json(AdminCmsRedirectDeleteSchema) },
  responses: { ...problemResponses(...EDIT_PROBLEMS), 204: { description: 'Deleted.' } },
});

/** Every A28 settings and redirects route. */
export const ADMIN_CMS_SETTINGS_ROUTES = [
  adminCmsSettingsListRoute,
  adminCmsSettingPutRoute,
  adminCmsRedirectListRoute,
  adminCmsRedirectCreateRoute,
  adminCmsRedirectPatchRoute,
  adminCmsRedirectDeleteRoute,
];
