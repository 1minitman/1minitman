import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  MemberActionResultSchema,
  MemberBulkSessionsRevokedSchema,
  MemberBulkSessionsRevokeSchema,
  MemberContentClearSchema,
  MemberCreditCreateSchema,
  MemberCreditSchema,
  MemberGrantCreateSchema,
  MemberGrantSchema,
  MemberReasonSchema,
  MemberRectifySchema,
  MemberReverificationCreateSchema,
  MemberReverificationSchema,
  MemberSessionsRevokedSchema,
} from '../schemas/member-admin-actions';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-05-API-04 (P-0399, TRX-213): non-sanction member actions [ADM A11]. Every route takes an
// `Idempotency-Key` and a reason; a member outside the admin's scope is 404 (rule 2); each write
// is audited in its own transaction (rule 7).

const common = {
  tags: ['Admin members'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const out = <T>(description: string, schema: T) => ({
  description,
  content: { 'application/json': { schema } },
});
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const memberId = z.object({ id: z.uuid() });
const request = <T>(body: T) => ({
  params: memberId,
  headers: IdempotencyHeadersSchema,
  body: json(body),
});

export const memberRectifyRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/members/{id}',
  summary: 'Rectify account fields',
  description:
    'First name, last name, locale and country only. Birth date and member-written text cannot be ' +
    'set here (rule 8). Audit `member.update` with the changed fields, masked.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.update',
  request: request(MemberRectifySchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: out('What changed.', MemberActionResultSchema),
  },
});

export const memberNicknameResetRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/nickname/reset',
  summary: 'Reset the nickname',
  description:
    'The nickname becomes the first name (at most 20 characters); the old one is held for ' +
    '`nickname.hold_days`. 409 `illegal_state` when the first name is too short to be a nickname. ' +
    'Audit `member.nickname.reset`.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.update',
  request: request(MemberReasonSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: out('What changed.', MemberActionResultSchema),
  },
});

export const memberContentClearRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/content/clear',
  summary: 'Clear member-written profile text',
  description:
    'Empties the named fields (bio, status note, job title, employer); nothing is written in their ' +
    'place (rule 8). Records a `remove_content` moderation action with an active `sanction` reason ' +
    'code (GAP-MOD05-09). Audit `member.content.clear`.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.update',
  request: request(MemberContentClearSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: out('What changed.', MemberActionResultSchema),
  },
});

export const memberProfileHideRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/profile/hide',
  summary: 'Hide the profile',
  description:
    "`profiles.is_hidden` with `hidden_reason = 'restricted'`. Audit `member.profile.hide`.",
  [ADMIN_PERMISSION_EXTENSION]: 'users.restrict',
  request: request(MemberReasonSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: out('What changed.', MemberActionResultSchema),
  },
});

export const memberSessionsRevokeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/sessions/revoke',
  summary: 'Sign the member out everywhere',
  description:
    'Revokes every live session and its refresh tokens, then puts the sessions on the deny list. ' +
    'Audit `member.sessions.revoke`.',
  [ADMIN_PERMISSION_EXTENSION]: 'sessions.revoke',
  request: request(MemberReasonSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: out('Sessions revoked.', MemberSessionsRevokedSchema),
  },
});

export const memberBulkSessionsRevokeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/sessions/revoke',
  summary: 'Sign several members out everywhere',
  description:
    'At most `admin.bulk_action_max` members (more is 422). Each member is revoked and audited on ' +
    'its own; an unknown or out-of-scope member is reported as `not_found`.',
  [ADMIN_PERMISSION_EXTENSION]: 'sessions.revoke',
  request: { headers: IdempotencyHeadersSchema, body: json(MemberBulkSessionsRevokeSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: out('One result per member.', MemberBulkSessionsRevokedSchema),
  },
});

export const memberGrantCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/grants',
  summary: 'Comp a plan',
  description:
    'An `admin_comp` grant of Premium or Gold until `ends_at` (required, in the future; rule 17), ' +
    'then `refresh_member_role()` in the same transaction. Audit `member.entitlement.grant`.',
  [ADMIN_PERMISSION_EXTENSION]: 'entitlements.grant',
  request: request(MemberGrantCreateSchema),
  responses: { ...problemResponses(...WRITE_PROBLEMS), 201: out('The grant.', MemberGrantSchema) },
});

export const memberCreditCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/credits',
  summary: 'Credit days',
  description:
    'A `billing_credits` row of 1–366 days; billing applies it (MOD-10; until then it stays ' +
    'unapplied). Audit `member.credit.create`.',
  [ADMIN_PERMISSION_EXTENSION]: 'entitlements.grant',
  request: request(MemberCreditCreateSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: out('The credit.', MemberCreditSchema),
  },
});

export const memberReverificationRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/reverification',
  summary: 'Ask the member to verify again',
  description:
    'A11 "Ask to re-verify" (MOD-05 plan §4.1; MOD-06 rule 23, P-0967). In one transaction: the ' +
    'open `reverification_requests` row, its `face_mismatch_review` case and a new badge ' +
    'application at `face_check` that carries the member’s original Black Badge purchase, so ' +
    'there is no charge. The member stays verified until the decision. Audit ' +
    '`member.reverify.request`. 409 `duplicate` while a request is open; 409 `illegal_state` ' +
    'for a member never verified or with no Black Badge purchase, or with a badge application ' +
    'already open.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.reverify',
  request: request(MemberReverificationCreateSchema),
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'illegal_state'),
    201: out('The request, its case and the application.', MemberReverificationSchema),
  },
});
