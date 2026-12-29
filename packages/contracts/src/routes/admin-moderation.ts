import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminClaimReleaseSchema,
  AdminMediaBulkDecideSchema,
  AdminMediaBulkDecisionSchema,
  AdminMediaClaimSchema,
  AdminMediaDecideSchema,
  AdminMediaDecisionSchema,
  AdminMediaDetailSchema,
  AdminMediaIdParamSchema,
  AdminModerationQueuePageSchema,
  AdminModerationQueueQuerySchema,
  AdminMediaRejectReasonListSchema,
  AdminPromptAnswerIdParamSchema,
  AdminPromptDecideSchema,
  AdminPromptDecisionSchema,
} from '../schemas/admin-moderation';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1` A13 (MOD-04-API-05; plan §4.1, rules 16–21, [ADM A13]; TRX-026, TRX-206): one
// permission, `media.moderate`, matched against each row's country and queue; a row outside the
// admin's scope is 404 (rule 21). Every write takes an Idempotency-Key and a reason.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = {
  tags: ['Admin moderation: media and prompts'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'media.moderate',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminModerationQueueRoute = createRoute({
  ...base,
  method: 'get',
  path: '/media/queue',
  summary: 'The A13 queue',
  description:
    'Open cases of one tab, oldest SLA first, within the admin’s scope: `media` (flagged by moderation), `face_match` (manual face review), `prompts` (answers pending or flagged, oldest change first), `group_avatars` (empty until MOD-12). A media in both queues is a row in each tab.',
  request: { query: AdminModerationQueueQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page of the queue.', content: body(AdminModerationQueuePageSchema) },
  },
});

export const adminMediaRejectReasonListRoute = createRoute({
  ...base,
  method: 'get',
  path: '/media/reject-reasons',
  summary: 'Media reject reasons',
  description:
    'The active `decision_reasons` of domain `media_reject`, in `sort` order: the codes a reject takes (rule 17). Read-only; P-0891.',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The reason codes.', content: body(AdminMediaRejectReasonListSchema) },
  },
});

export const adminMediaDetailRoute = createRoute({
  ...base,
  method: 'get',
  path: '/media/{id}',
  summary: 'One media item',
  description:
    'The media, its cases and its moderation actions, newest first (TRX-026). Each open writes one `member.view` audit row for the owner (P-1042); unknown or outside scope is 404 and writes none.',
  request: { params: AdminMediaIdParamSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The media.', content: body(AdminMediaDetailSchema) },
  },
});

export const adminMediaClaimRoute = createRoute({
  ...base,
  method: 'post',
  path: '/media/{id}/claim',
  summary: 'Claim a media item',
  description:
    'Claims every open case of the media for the caller. A claim idle past `cases.claim_timeout_minutes` may be taken; another live claim is 409 `already_claimed`. Media still in the pipeline (no case yet) is 409 `media_not_ready`. Audited `media.claim`.',
  request: { params: AdminMediaIdParamSchema, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'already_claimed', 'media_not_ready'),
    200: { description: 'The claimed cases.', content: body(AdminMediaClaimSchema) },
  },
});

export const adminMediaReleaseRoute = createRoute({
  ...base,
  method: 'post',
  path: '/media/{id}/release',
  summary: 'Release a claim',
  description:
    'The caller’s claim on the media goes back to the queue (TRX-026). Someone else’s live claim is 409 `already_claimed`; no claim is 409 `illegal_state`. Audited `media.release`.',
  request: {
    params: AdminMediaIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminClaimReleaseSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'already_claimed', 'illegal_state'),
    200: { description: 'The released cases.', content: body(AdminMediaClaimSchema) },
  },
});

export const adminMediaDecideRoute = createRoute({
  ...base,
  method: 'post',
  path: '/media/{id}/decide',
  summary: 'Decide a media item',
  description:
    'Approve (rule 16: a manual face review needs `face_match`), reject (rule 17: a `media_reject` reason), hide (rule 18: a main photo hides the profile instead) or escalate (back to the queue at priority 1). Decides every open case of the media, claiming it first if it is free. A state the database refuses is 409 `illegal_state` with a readable detail. Audited `media.approve`, `media.reject`, `media.hide` or `media.escalate`, with one `moderation_actions` row.',
  request: {
    params: AdminMediaIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminMediaDecideSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'already_claimed', 'illegal_state', 'media_not_ready'),
    200: { description: 'The media after the decision.', content: body(AdminMediaDecisionSchema) },
  },
});

export const adminMediaBulkDecideRoute = createRoute({
  ...base,
  method: 'post',
  path: '/media/bulk-decide',
  summary: 'Approve or reject several media items',
  description:
    'Rule 20: media only, at most `media.bulk_decide_max` (50), never voice; all or nothing. Each item gets its `moderation_actions` row; the request is audited once, `media.bulk_decide`. An item out of scope is 404; one claimed by someone else is 409.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminMediaBulkDecideSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'already_claimed', 'illegal_state', 'media_not_ready'),
    200: { description: 'The items decided.', content: body(AdminMediaBulkDecisionSchema) },
  },
});

export const adminPromptDecideRoute = createRoute({
  ...base,
  method: 'post',
  path: '/prompts/{id}/decide',
  summary: 'Approve or remove a prompt answer',
  description:
    'Approve, or remove with no Undo (rule 19: the member is told; admins never edit the words). A removal needs a reason code; outside production any well-formed code, in production 409 until the `prompt_remove` reasons exist (GAP-MOD04-12). Audited `prompt.approve` or `prompt.remove`.',
  request: {
    params: AdminPromptAnswerIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminPromptDecideSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: {
      description: 'The answer after the decision.',
      content: body(AdminPromptDecisionSchema),
    },
  },
});
