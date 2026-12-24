import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  MemberBanRequestSchema,
  MemberDuplicateResolveSchema,
  MemberUnbanRequestSchema,
} from '../schemas/member-bans';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-05-API-06 (P-0402, TRX-216): ban, unban and duplicate resolution, each through a second
// admin's approval with step-up (`users.ban`, `users.merge`: reason, approval, re-auth). The
// request answers 202; the approval executes the stored change (rules 13, 14, 16).

const common = {
  tags: ['Admin members'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const ASK_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'illegal_state',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: { 'application/json': { schema: AdminApprovalAcceptedSchema } },
  },
};

export const memberBanRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/bans',
  summary: 'Ask to ban a member',
  description:
    'Rule 13: never executes directly. A second admin with `users.ban` approves within 72 h; the ' +
    'approval bans the account (no end), revokes its sessions, keeps the face template for ban ' +
    'checks, bans its devices, hides the profile and cancels the web subscription at period end. ' +
    'An account already banned is 409 `illegal_state`. Audit `member.ban.request`, then `member.ban`.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.ban',
  request: {
    params: z.object({ id: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(MemberBanRequestSchema),
  },
  responses: { ...problemResponses(...ASK_PROBLEMS), ...accepted },
});

export const memberUnbanRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/{id}/bans/{rid}/lift',
  summary: 'Ask to lift a ban',
  description:
    'Rule 14: the same approval path. The approval lifts the ban, clears the device bans it set ' +
    'and the face-template hold, settles the account status and shows the profile again when ' +
    'nothing else hides it. Audit `member.unban.request`, then `member.unban`.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.ban',
  request: {
    params: z.object({ id: z.uuid(), rid: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(MemberUnbanRequestSchema),
  },
  responses: { ...problemResponses(...ASK_PROBLEMS), ...accepted },
});

export const memberDuplicateResolveRoute = createRoute({
  ...common,
  method: 'post',
  path: '/members/duplicates/resolve',
  summary: 'Ask to resolve a duplicate account',
  description:
    'Rule 16: one account is closed and nothing is merged. `ban_evasion` bans it on approval, ' +
    'so it also needs `users.ban` over the closed account, of the requester as on the ban route ' +
    '(403 `permission`, or 404 outside its scope) and of the approver (GAP-MOD05-21); ' +
    '`innocent` schedules its deletion with the 14-day grace. In production `innocent` answers 409 ' +
    '`illegal_state` until a notice template exists (GAP-MOD05-13). Audit ' +
    '`member.duplicate.resolve.request`, then `member.duplicate.resolve`.',
  [ADMIN_PERMISSION_EXTENSION]: 'users.merge',
  request: { headers: IdempotencyHeadersSchema, body: json(MemberDuplicateResolveSchema) },
  responses: { ...problemResponses(...ASK_PROBLEMS), ...accepted },
});
