import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminDetectionDismissSchema,
  AdminDetectionIdParamsSchema,
  AdminDetectionListQuerySchema,
  AdminDetectionPageSchema,
  AdminDetectionProposeSchema,
  AdminDetectionSchema,
  AdminNetworkResponseListQuerySchema,
  AdminNetworkResponsePageSchema,
} from '../schemas/admin-network-detections';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Detections and responses (MOD-17-API-04, second part, P-0781; MOD-17 plan §4.1, rules 1, 2, 7;
// [ADM A32]; TRX-556). Viewing needs `network.read`; proposing and dismissing need
// `network.respond` and a reason (rule 1); a response is decided by a holder of the response's own
// permission (`security.ip_lists` or `security.rate_limits`), never the requester (rule 2).

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE = [
  ...READ,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = {
  tags: ['Admin network: detections'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminDetectionListRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  method: 'get',
  path: '/network/detections',
  summary: 'Detections',
  description:
    'Newest first; filter by `status`. Each carries its linked response’s state: a response that expired, was rejected or cancelled, or failed may be proposed again.',
  request: { query: AdminDetectionListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of detections.', content: json(AdminDetectionPageSchema) },
  },
});

export const adminDetectionProposeRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'network.respond',
  method: 'post',
  path: '/network/detections/{id}/propose',
  summary: 'Propose a response to a detection',
  description:
    'Rule 2: an approval request (202). `block_ip` and `allow_list` ask for an IP rule on the detection’s prefix (`security.ip_rule.create`, decided under `security.ip_lists`, with that executor’s checks: rule 3, duplicates, the rule 9 self-lockout guard); `rate_limit` asks MOD-02 to change a policy (`security.rate_limit.update`, decided under `security.rate_limits`). The detection becomes `responded` with the request (rule 7); a rejected or cancelled request reopens it. 409 `illegal_state` unless the detection is open or its last response is dead; 422 for an IP response to a subject that is not an IP prefix. Audited as `network.response.propose` with the response’s `.request`.',
  request: {
    params: AdminDetectionIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminDetectionProposeSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...WRITE,
      'not_found',
      'illegal_state',
      'duplicate',
      'dependency_unavailable',
    ),
    202: { description: 'Sent for approval.', content: json(AdminApprovalAcceptedSchema) },
  },
});

export const adminDetectionDismissRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'network.respond',
  method: 'post',
  path: '/network/detections/{id}/dismiss',
  summary: 'Dismiss a detection',
  description:
    'GAP-MOD17-06 (TRX-026): an open detection, or one whose response is dead, becomes `dismissed`. 409 `illegal_state` otherwise. Audited as `security.detection.dismiss`.',
  request: {
    params: AdminDetectionIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminDetectionDismissSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'illegal_state'),
    200: { description: 'Dismissed.', content: json(AdminDetectionSchema) },
  },
});

export const adminNetworkResponseListRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  method: 'get',
  path: '/network/responses',
  summary: 'Responses',
  description:
    'Response requests (IP rules and rate-limit changes proposed for a detection), newest first, with their state and detection; filter by `state`.',
  request: { query: AdminNetworkResponseListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of responses.', content: json(AdminNetworkResponsePageSchema) },
  },
});
