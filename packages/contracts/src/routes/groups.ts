import { createRoute } from '@hono/zod-openapi';
import {
  CreateGroupRequestSchema,
  GroupCursorQuerySchema,
  GroupDetailSchema,
  GroupIdParamsSchema,
  GroupInviteAnswerSchema,
  GroupInviteCandidatesPageSchema,
  GroupInviteCandidatesQuerySchema,
  GroupInviteIdParamsSchema,
  GroupInviteRequestSchema,
  GroupInviteResultSchema,
  GroupInvitesPageSchema,
  GroupMemberParamsSchema,
  GroupMemberSchema,
  GroupMembersPageSchema,
  GroupMembersQuerySchema,
  GroupMembershipSchema,
  GroupMessageParamsSchema,
  GroupMessagesPageSchema,
  GroupMuteRequestSchema,
  GroupPinnedSchema,
  GroupReactionRequestSchema,
  GroupReactionsSchema,
  GroupReadRequestSchema,
  GroupRoleRequestSchema,
  GroupTransferRequestSchema,
  GroupsPageSchema,
  GroupsQuerySchema,
  PatchGroupRequestSchema,
  SendGroupMessageRequestSchema,
  SendGroupMessageResultSchema,
} from '../schemas/groups';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// Groups on the member surface `/v1` (MOD-12-API-01, P-0533; MOD-12 plan §4.1; TR §8.2 with the
// v3.6 additions TRX-002 and TRX-037; TRX-318). Every route is registered in the API's OpenAPI
// document before its handler exists (`apps/api` `surfaces/docs-only.ts`, `x-1mm-status:
// not-built`) and answers 404 until its handler task (MOD-12-API-02 to -08) mounts it. Each route's
// problems are those of its §4.1 row plus the session codes, `feature_disabled` (`groups.enabled`
// off, rule 1), `validation` where it takes input, `not_found` where it names a resource and
// `rate_limited`. Group posts use the `group_messages.user` policy (0134); the rest the default.
// `GET /v1/groups/invite-candidates` is a fixed path beside `/v1/groups/{id}`: a handler mounts it
// before the `{id}` routes.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const route = (policy: string | null) => ({
  tags: ['Groups'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: policy,
});

export const groupsListRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups',
  summary: 'Groups to browse (D12, D8)',
  description:
    "A keyset page of group cards with the caller's membership. Every member may browse (TRX-002); `pending_review`, removed and invite-only groups are never listed (rules 6, 8). `near` orders by distance from the caller's stored location (GAP-MOD12-21), `q` searches, `topic` filters, `mine` lists the caller's own groups (TRX-037).",
  request: { query: GroupsQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'feature_disabled', 'validation', 'rate_limited'),
    200: { description: 'One page.', content: body(GroupsPageSchema) },
  },
});

export const groupCreateRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups',
  summary: 'Create a group (GC1–GC5)',
  description:
    "Needs Premium or Gold and fewer owned groups than `groups.own_max` (rule 2: 403 `entitlement`, upsell D15, while a higher plan lifts the limit; 409 `own_limit_reached` at the Gold limit). The name and rules pass the contact filter (422 `validation`, rule 3). The group starts `pending_review` with a `group_review` case and the owner's membership (rules 6, 7).",
  request: { headers: IdempotencyHeadersSchema, body: json(CreateGroupRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'entitlement',
      'own_limit_reached',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    201: { description: 'The new group.', content: body(GroupDetailSchema) },
  },
});

export const groupDetailRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups/{id}',
  summary: 'A group (D13A)',
  description:
    "The group, its owner rules and the caller's membership; the owner also sees the rename note. 404 for an invite-only group the caller is not in or invited to, a removed group, or one whose owner is in a blocked pair with the caller.",
  request: { params: GroupIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
    ),
    200: { description: 'The group.', content: body(GroupDetailSchema) },
  },
});

export const groupPatchRoute = createRoute({
  ...route(null),
  method: 'patch',
  path: '/groups/{id}',
  summary: 'Edit a group (owner)',
  description:
    "Owner only (403 `group_role_required`); `If-Match` from the detail's `ETag` (428 without it, 412 `precondition_failed` when the group changed). A new name returns the group to review and clears the review note (rule 18). `status` moves between `active` and `paused` only, never from review (409 `illegal_state`; TRX-037).",
  request: {
    params: GroupIdParamsSchema,
    headers: IfMatchHeadersSchema,
    body: json(PatchGroupRequestSchema),
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'precondition_required',
      'precondition_failed',
      'illegal_state',
    ),
    200: { description: 'The group.', content: body(GroupDetailSchema) },
  },
});

export const groupDeleteRoute = createRoute({
  ...route(null),
  method: 'delete',
  path: '/groups/{id}',
  summary: 'Delete a group (owner)',
  description: "Owner only. Sets `status = 'deleted'` and `deleted_at`; safe to repeat.",
  request: { params: GroupIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    204: { description: 'Deleted.' },
  },
});

export const groupJoinRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/join',
  summary: 'Join a group (D13)',
  description:
    'Needs the Black Badge (403 `entitlement`, upsell B0; TRX-002). `public` joins at once, `ask` waits as `pending_approval` (rule 8); an invite-only group is joined only through an invite (403 `group_role_required`). 409 `group_full` at `max_members` (rule 9); 403 `group_banned`.',
  request: { params: GroupIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'entitlement',
      'group_role_required',
      'group_full',
      'group_banned',
      'group_paused',
    ),
    200: { description: "The caller's membership.", content: body(GroupMembershipSchema) },
  },
});

export const groupLeaveRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/leave',
  summary: 'Leave a group (D13A)',
  description:
    'Sets `left` and `left_at` and lowers the count (rule 17); safe to repeat. The owner must transfer first (409 `owner_cannot_leave`).',
  request: { params: GroupIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'owner_cannot_leave',
    ),
    204: { description: 'Left.' },
  },
});

export const groupMuteRoute = createRoute({
  ...route(null),
  method: 'put',
  path: '/groups/{id}/mute',
  summary: 'Mute a group (D13A)',
  description: 'Muted members get no push for new messages (rule 14).',
  request: { params: GroupIdParamsSchema, body: json(GroupMuteRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
    ),
    200: { description: "The caller's membership.", content: body(GroupMembershipSchema) },
  },
});

export const groupMessagesRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups/{id}/messages',
  summary: "A group's messages (D13)",
  description:
    "Active members only (403 `group_role_required`). Newest first by (`created_at`, `id`), each with `is_pinned` (the pinned strip is GAP-MOD12-38); a blocked pair's messages are never returned (rule 19).",
  request: { params: GroupIdParamsSchema, query: GroupCursorQuerySchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    200: { description: 'One page.', content: body(GroupMessagesPageSchema) },
  },
});

export const groupMessageSendRoute = createRoute({
  ...route('group_messages.user'),
  method: 'post',
  path: '/groups/{id}/messages',
  summary: 'Post in a group (D13)',
  description:
    'Needs `groups.post` (403 `entitlement`, upsell D15 Premium) in every group, and in an admins-only group also the owner / admin role (403 `group_role_required`, checked first); an owner or admin whose plan lapsed cannot post (DEC-031); 403 `restricted` under a `group_posts` restriction; 422 `safety_filter`; 409 `group_paused` (rules 10–12). A repeated `client_msg_id` returns the original (rule 13); one used for another group is 422.',
  request: { params: GroupIdParamsSchema, body: json(SendGroupMessageRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'entitlement',
      'group_role_required',
      'restricted',
      'safety_filter',
      'group_paused',
    ),
    201: { description: 'The stored message.', content: body(SendGroupMessageResultSchema) },
  },
});

export const groupMessageDeleteRoute = createRoute({
  ...route(null),
  method: 'delete',
  path: '/groups/{id}/messages/{messageId}',
  summary: 'Delete a group message',
  description: 'The sender, the owner or an admin (TRX-037).',
  request: { params: GroupMessageParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    204: { description: 'Deleted.' },
  },
});

export const groupReactionSetRoute = createRoute({
  ...route(null),
  method: 'put',
  path: '/groups/{id}/messages/{messageId}/reaction',
  summary: 'React to a group message',
  description:
    'One emoji per member per message from `groups.reaction_set` (rule 20; TRX-037, TRX-101); another emoji is 422. Every active member may react; 409 `group_paused`. While the set is not configured (GAP-MOD12-36) the answer is 409 `illegal_state`.',
  request: { params: GroupMessageParamsSchema, body: json(GroupReactionRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'group_paused',
      'illegal_state',
    ),
    200: { description: "The message's reactions.", content: body(GroupReactionsSchema) },
  },
});

export const groupReactionDeleteRoute = createRoute({
  ...route(null),
  method: 'delete',
  path: '/groups/{id}/messages/{messageId}/reaction',
  summary: 'Remove my reaction',
  description: 'TRX-037; safe to repeat.',
  request: { params: GroupMessageParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
    ),
    204: { description: 'Removed.' },
  },
});

export const groupReadRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/read',
  summary: 'Mark a group read',
  description:
    "Moves the caller's read position and clears their unread count (TRX-037; GAP-MOD12-17).",
  request: { params: GroupIdParamsSchema, body: json(GroupReadRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    200: { description: "The caller's membership.", content: body(GroupMembershipSchema) },
  },
});

export const groupMembersRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups/{id}/members',
  summary: "A group's members (D13A)",
  description:
    'Active members for active members; the owner and admins may also list `pending_approval`. A blocked pair never appears (rule 19; TRX-037).',
  request: { params: GroupIdParamsSchema, query: GroupMembersQuerySchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    200: { description: 'One page.', content: body(GroupMembersPageSchema) },
  },
});

export const groupMemberApproveRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/members/{userId}/approve',
  summary: 'Approve a join request',
  description: 'Owner or admin (403 `group_role_required`); 409 `not_pending`; 409 `group_full`.',
  request: { params: GroupMemberParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'not_pending',
      'group_full',
    ),
    200: { description: 'The membership.', content: body(GroupMemberSchema) },
  },
});

export const groupMemberDeclineRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/members/{userId}/decline',
  summary: 'Decline a join request',
  description: 'Owner or admin (TRX-037); 409 `not_pending`.',
  request: { params: GroupMemberParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'not_pending',
    ),
    200: { description: 'The membership.', content: body(GroupMemberSchema) },
  },
});

export const groupMemberRemoveRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/members/{userId}/remove',
  summary: 'Remove a member',
  description: 'Owner or admin; the owner cannot be removed (409 `owner_cannot_leave`).',
  request: { params: GroupMemberParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'owner_cannot_leave',
    ),
    200: { description: 'The membership.', content: body(GroupMemberSchema) },
  },
});

export const groupMemberRoleRoute = createRoute({
  ...route(null),
  method: 'put',
  path: '/groups/{id}/members/{userId}/role',
  summary: "Set a member's role",
  description:
    "Owner only (TRX-037): `admin` or `member`, for an active member; the owner's own role is 409 `illegal_state`; a blocked pair is 404 (rule 19).",
  request: { params: GroupMemberParamsSchema, body: json(GroupRoleRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'illegal_state',
    ),
    200: { description: 'The membership.', content: body(GroupMemberSchema) },
  },
});

export const groupTransferRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/transfer',
  summary: 'Transfer ownership',
  description:
    'Owner only (TRX-037): to an active admin not in a blocked pair with the owner (404 otherwise); a member who is not an admin is 409 `illegal_state`; the old owner becomes an admin.',
  request: { params: GroupIdParamsSchema, body: json(GroupTransferRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'illegal_state',
    ),
    200: { description: 'The group.', content: body(GroupDetailSchema) },
  },
});

export const groupInvitesSendRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/groups/{id}/invites',
  summary: 'Invite people (GC3)',
  description:
    'Active members of a group that is not paused; only people matched or chatted with, at most `groups.invite_batch_max` a request (rule 15). Each id is invited or skipped with a reason (GAP-MOD12-18).',
  request: { params: GroupIdParamsSchema, body: json(GroupInviteRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'group_paused',
    ),
    200: { description: 'Invited and skipped ids.', content: body(GroupInviteResultSchema) },
  },
});

export const myGroupInvitesRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/me/group-invites',
  summary: 'My group invites (TRX-037)',
  description: 'Pending invites to the caller, newest first.',
  request: { query: GroupCursorQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'feature_disabled', 'validation', 'rate_limited'),
    200: { description: 'One page.', content: body(GroupInvitesPageSchema) },
  },
});

export const groupInviteCandidatesRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups/invite-candidates',
  summary: 'People I can invite (TRX-037)',
  description: 'People the caller has matched or chatted with; blocks excluded.',
  request: { query: GroupInviteCandidatesQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'feature_disabled', 'validation', 'rate_limited'),
    200: { description: 'One page.', content: body(GroupInviteCandidatesPageSchema) },
  },
});

export const groupInviteAcceptRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/group-invites/{id}/accept',
  summary: 'Accept a group invite',
  description:
    'The invitee only (404 otherwise); 409 `not_pending` when expired or answered (rule 16); 409 `group_full`. Accepting needs what joining needs: the Black Badge (403 `entitlement`, upsell B0; GAP-MOD12-31), a group not paused (409 `group_paused`) and no ban (403 `group_banned`); the join and ask rules do not apply.',
  request: { params: GroupInviteIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'not_pending',
      'group_full',
      'entitlement',
      'group_paused',
      'group_banned',
    ),
    200: { description: 'The invite and the membership.', content: body(GroupInviteAnswerSchema) },
  },
});

export const groupInviteDeclineRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/group-invites/{id}/decline',
  summary: 'Decline a group invite',
  description: 'The invitee only; 409 `not_pending`.',
  request: { params: GroupInviteIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'not_pending',
    ),
    200: { description: 'The invite.', content: body(GroupInviteAnswerSchema) },
  },
});

/** Every member Groups route, in the order a handler mounts them. */
export const groupMessagePinRoute = createRoute({
  ...route(null),
  method: 'put',
  path: '/groups/{id}/messages/{messageId}/pin',
  summary: 'Pin a group message',
  description:
    "The owner or an admin (or a meet-up card's creator); an undeleted message; at most `groups.pinned_max` pinned (409 `illegal_state`; GAP-MOD12-38). Safe to repeat.",
  request: { params: GroupMessageParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
      'illegal_state',
    ),
    204: { description: 'Pinned.' },
  },
});

export const groupMessageUnpinRoute = createRoute({
  ...route(null),
  method: 'delete',
  path: '/groups/{id}/messages/{messageId}/pin',
  summary: 'Unpin a group message',
  description: "The owner or an admin (or a meet-up card's creator). Safe to repeat.",
  request: { params: GroupMessageParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    204: { description: 'Unpinned.' },
  },
});

export const groupPinnedRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/groups/{id}/pinned',
  summary: "A group's pinned strip (D13)",
  description:
    "Active members only (403 `group_role_required`). Every pinned, undeleted message, newest first (normally at most `groups.pinned_max`; a lowered limit hides none); a blocked pair's are never returned (rule 19; GAP-MOD12-38).",
  request: { params: GroupIdParamsSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'feature_disabled',
      'validation',
      'rate_limited',
      'not_found',
      'group_role_required',
    ),
    200: { description: 'The strip.', content: body(GroupPinnedSchema) },
  },
});

export const GROUP_MEMBER_ROUTES = [
  groupsListRoute,
  groupCreateRoute,
  groupDetailRoute,
  groupPatchRoute,
  groupDeleteRoute,
  groupJoinRoute,
  groupLeaveRoute,
  groupMuteRoute,
  groupMessagesRoute,
  groupMessageSendRoute,
  groupMessageDeleteRoute,
  groupReactionSetRoute,
  groupReactionDeleteRoute,
  groupReadRoute,
  groupMessagePinRoute,
  groupMessageUnpinRoute,
  groupPinnedRoute,
  groupMembersRoute,
  groupMemberApproveRoute,
  groupMemberDeclineRoute,
  groupMemberRemoveRoute,
  groupMemberRoleRoute,
  groupTransferRoute,
  groupInvitesSendRoute,
  myGroupInvitesRoute,
  groupInviteCandidatesRoute,
  groupInviteAcceptRoute,
  groupInviteDeclineRoute,
] as const;
