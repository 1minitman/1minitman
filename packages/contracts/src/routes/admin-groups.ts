import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminGroupActionSchema,
  AdminGroupDetailSchema,
  AdminGroupMembersPageSchema,
  AdminGroupMembersQuerySchema,
  AdminGroupRenameRequestSchema,
  AdminGroupsPageSchema,
  AdminGroupsQuerySchema,
  AdminGroupTransferSchema,
  GroupIdParamsSchema,
  GroupMemberParamsSchema,
} from '../schemas/groups';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1` A18 Groups (MOD-12-API-01, P-0533; MOD-12 plan §4.1 admin table, §5; TR §7 with
// TRX-026; TRX-318). One permission, `groups.moderate`, matched against the group's city and
// country; a group outside the admin's scope is 404 (rule 21). Every write takes an
// Idempotency-Key and a reason and writes its audit event. No route returns a message body
// (rule 22). Not in the admin OpenAPI document until MOD-12-API-09 mounts them with their App. E
// rows (api-coordinator, 15 Dec 2026: MOD-01's admin gates walk every admin operation;
// GAP-MOD12-22 names the two audit events the plan leaves out).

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
  tags: ['Admin groups'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'groups.moderate',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const detail = { 200: { description: 'The group.', content: body(AdminGroupDetailSchema) } };

export const adminGroupsListRoute = createRoute({
  ...base,
  method: 'get',
  path: '/groups',
  summary: 'The A18 list',
  description:
    'Keyset list within the admin’s scope; default `pending_review`, oldest first (plan §4.1). Filters: status, city, join rule, has reports (TRX-026), name search.',
  request: { query: AdminGroupsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page.', content: body(AdminGroupsPageSchema) },
  },
});

export const adminGroupDetailRoute = createRoute({
  ...base,
  method: 'get',
  path: '/groups/{id}',
  summary: 'A group (A18 detail)',
  description:
    'Info, owner rules, member counts by role and status, flagged-message, report and event counts (TRX-026; GAP-MOD12-20). No message content (rule 22).',
  request: { params: GroupIdParamsSchema },
  responses: { ...problemResponses(...READ_PROBLEMS, 'not_found'), ...detail },
});

export const adminGroupMembersRoute = createRoute({
  ...base,
  method: 'get',
  path: '/groups/{id}/members',
  summary: "A group's members (A18 detail)",
  description:
    'P-0896 (TRX-671): keyset pages of 50, owner first, then admins, then members, oldest first; filters: group role, membership status. Each with nickname, group role, status, tier and join time. Out of scope or unknown: 404 (rule 21). No message content (rule 22).',
  request: { params: GroupIdParamsSchema, query: AdminGroupMembersQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'One page.', content: body(AdminGroupMembersPageSchema) },
  },
});

const action = (
  name: string,
  summary: string,
  description: string,
  states: readonly ProblemCode[],
) =>
  createRoute({
    ...base,
    method: 'post',
    path: `/groups/{id}/${name}`,
    summary,
    description,
    request: {
      params: GroupIdParamsSchema,
      headers: IdempotencyHeadersSchema,
      body: json(AdminGroupActionSchema),
    },
    responses: { ...problemResponses(...WRITE_PROBLEMS, ...states), ...detail },
  });

export const adminGroupApproveRoute = action(
  'approve',
  'Approve a group',
  '`pending_review` → `active`; closes the `group_review` case with `approve_group`, writes N32 to the owner. No invite is stored for a group in review, so none is released (GAP-MOD12-34). Audit `group.approve`.',
  ['not_pending'],
);
export const adminGroupPauseRoute = action(
  'pause',
  'Pause a group',
  '→ `paused`: hidden from discovery; posting and joining refused. Audit `group.pause`.',
  ['illegal_state'],
);
export const adminGroupResumeRoute = action(
  'resume',
  'Resume a paused group',
  '`paused` → `active` (TRX-026).',
  ['illegal_state'],
);
export const adminGroupRemoveRoute = action(
  'remove',
  'Remove a group',
  '→ `removed`; case decision `remove_group`. Audit `group.remove`.',
  ['illegal_state'],
);
export const adminGroupDismissReportsRoute = action(
  'dismiss-reports',
  'Keep a group and dismiss its reports',
  'P-0746 (GAP-MOD12-48): the group stays as it is; the open review cases of its reports are decided `dismiss` and their reports resolved `dismissed`. 409 `illegal_state` when no report of the group is open. Audit `group.reports.dismiss`.',
  ['illegal_state'],
);

export const adminGroupTransferRoute = createRoute({
  ...base,
  method: 'post',
  path: '/groups/{id}/transfer',
  summary: 'Transfer a group',
  description:
    'To an active `admin`-role member; the old owner becomes `admin`, in one statement so one active owner holds (`uq_group_one_owner`). Audit `group.transfer`.',
  request: {
    params: GroupIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminGroupTransferSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'group_role_required'), ...detail },
});

export const adminGroupRequestRenameRoute = createRoute({
  ...base,
  method: 'post',
  path: '/groups/{id}/request-rename',
  summary: 'Ask the owner to rename',
  description:
    'Sets the rename note the owner sees (`review_note_key`, TRX-026). Audit `group.reject_name`.',
  request: {
    params: GroupIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminGroupRenameRequestSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS), ...detail },
});

export const adminGroupMemberRemoveRoute = createRoute({
  ...base,
  method: 'post',
  path: '/groups/{id}/members/{userId}/remove',
  summary: 'Remove a member',
  description:
    'Sets the membership `removed` with `removed_by_admin` (TRX-026). The owner cannot be removed (409 `owner_cannot_leave`).',
  request: {
    params: GroupMemberParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminGroupActionSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'owner_cannot_leave'), ...detail },
});

/** Every admin Groups route. */
export const GROUP_ADMIN_ROUTES = [
  adminGroupsListRoute,
  adminGroupDetailRoute,
  adminGroupMembersRoute,
  adminGroupApproveRoute,
  adminGroupPauseRoute,
  adminGroupResumeRoute,
  adminGroupRemoveRoute,
  adminGroupDismissReportsRoute,
  adminGroupTransferRoute,
  adminGroupRequestRenameRoute,
  adminGroupMemberRemoveRoute,
] as const;
