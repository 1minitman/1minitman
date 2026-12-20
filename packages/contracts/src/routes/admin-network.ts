import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminIncidentCreateSchema,
  AdminIncidentIdParamsSchema,
  AdminIncidentListQuerySchema,
  AdminIncidentPageSchema,
  AdminIncidentPatchSchema,
  AdminIncidentSchema,
} from '../schemas/admin-network';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import { ETagSchema } from '../schemas/primitives';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The security incidents register on `/admin/v1` (MOD-17-API-05, P-0656; MOD-17 plan §4.1
// lines 180–182, §4.3 rules 12–15; [ADM A32]; TRX-437). All four need `security.incidents`;
// writes take a reason and a fresh step-up (the permission's flags, migration 0205), an
// `Idempotency-Key`, and a PATCH its `If-Match`.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE = [
  ...READ,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const INCIDENTS = 'Admin network: incidents';
const common = {
  tags: [INCIDENTS],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'security.incidents',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const withETag = { headers: z.object({ ETag: ETagSchema }) };

export const adminIncidentListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/network/incidents',
  summary: 'Security incidents',
  description:
    'Newest first by `aware_at`; filter by `status` and `severity`. A `data_breach` incident carries its NDPA clock (rule 12): 72 hours from `aware_at`, stopped by `regulator_notified_at`; shown only, nothing notifies anyone.',
  request: { query: AdminIncidentListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of incidents.', content: body(AdminIncidentPageSchema) },
  },
});

export const adminIncidentGetRoute = createRoute({
  ...common,
  method: 'get',
  path: '/network/incidents/{id}',
  summary: 'One security incident',
  description: 'The incident with its timeline, links and NDPA clock. The `ETag` is its version.',
  request: { params: AdminIncidentIdParamsSchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The incident.', ...withETag, content: body(AdminIncidentSchema) },
  },
});

export const adminIncidentCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/network/incidents',
  summary: 'Open a security incident',
  description:
    'Opens an incident (SI-nnnn), by hand or from a detection, a security alert or an audit-chain break (rule 14): each linked row keeps the incident’s id unless it already belongs to one. A link to an unknown row is 404. Audited `security.incident.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminIncidentCreateSchema) },
  responses: {
    ...problemResponses(...WRITE, 'not_found'),
    201: { description: 'Opened.', ...withETag, content: body(AdminIncidentSchema) },
  },
});

export const adminIncidentPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/network/incidents/{id}',
  summary: 'Update a security incident',
  description:
    'Status forward only (open → contained → resolved → post_mortem; rule 13; a step back or a skip back is 409 `illegal_state`), the owner, a timeline note (appended), member impact, the regulator fields, the post-mortem link and more links. `If-Match` is the version. Audited `security.incident.update` with the changed fields; the regulator notice text is never copied into the audit row.',
  request: {
    params: AdminIncidentIdParamsSchema,
    headers: z.object({ ...IdempotencyHeadersSchema.shape, ...IfMatchHeadersSchema.shape }),
    body: json(AdminIncidentPatchSchema),
  },
  responses: {
    ...problemResponses(
      ...WRITE,
      'not_found',
      'illegal_state',
      'precondition_required',
      'precondition_failed',
    ),
    200: { description: 'The incident.', ...withETag, content: body(AdminIncidentSchema) },
  },
});

export const ADMIN_NETWORK_ROUTES = [
  adminIncidentListRoute,
  adminIncidentGetRoute,
  adminIncidentCreateRoute,
  adminIncidentPatchRoute,
] as const;
