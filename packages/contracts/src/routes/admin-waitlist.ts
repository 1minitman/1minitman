import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminBetaInviteRevokeSchema,
  AdminBetaInviteSchema,
  AdminBetaInviteSendSchema,
  AdminWaitlistCountsQuerySchema,
  AdminWaitlistCountsSchema,
  AdminWaitlistExportSchema,
  AdminWaitlistIdParamsSchema,
  AdminWaitlistListQuerySchema,
  AdminWaitlistNotifyLaunchSchema,
  AdminWaitlistPageSchema,
} from '../schemas/admin-waitlist';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The waitlist in the admin console (MOD-15-API-08b, P-0645; TRX-428; MOD-15 plan §4.2 rows
// `GET /cms/waitlist` · exports, `POST /cms/waitlist/notify-launch`, beta invites (GAP-MOD15-07);
// rule 19; [ADM A29]). Lists and counts take `content.manage`; the export `newsletter.export`
// (through a second admin's approval); the launch message `notifications.broadcast` (approval
// as a broadcast); invites `waitlist.invite`. Every write takes an `Idempotency-Key` and a reason.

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
const TAG = 'Admin CMS: waitlist';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const withKey = { headers: IdempotencyHeadersSchema };

export const adminWaitlistListRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  method: 'get',
  path: '/cms/waitlist',
  summary: 'Waitlist entries',
  description:
    'Newest first, by city, country, state and join date. No address is shown: an entry carries its city, state, dates, campaign and source only.',
  request: { query: AdminWaitlistListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'A page of entries.', content: body(AdminWaitlistPageSchema) },
  },
});

export const adminWaitlistCountsRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  method: 'get',
  path: '/cms/waitlist/counts',
  summary: 'Waitlist counts per city and week',
  description:
    'Entries by city (or the name typed for a city not listed) and ISO week of joining, per state, over the last `weeks` weeks. Deleted entries are not counted.',
  request: { query: AdminWaitlistCountsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The counts.', content: body(AdminWaitlistCountsSchema) },
  },
});

export const adminWaitlistExportRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'newsletter.export',
  method: 'post',
  path: '/cms/waitlist/export',
  summary: 'Ask for approval to export the waitlist',
  description:
    'A CSV of the entries the filters select, built once a second admin approves (`waitlist.export.request`); 409 `duplicate` while the admin’s earlier export waits for approval. Addresses are opened only for entries that opted in to marketing and are confirmed, invited or notified; every other entry is a row without an address, so the counts reconcile. The file is listed under the console’s exports when ready.',
  request: { ...withKey, body: json(AdminWaitlistExportSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'dependency_unavailable'),
    202: {
      description: 'Sent for approval; nothing is built yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminWaitlistNotifyLaunchRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'notifications.broadcast',
  method: 'post',
  path: '/cms/waitlist/notify-launch',
  summary: 'Ask for approval to tell a city’s waitlist it is open',
  description:
    'Once a second admin approves (`waitlist.launch_notify.request`), every confirmed entry of the city is sent W02 once and becomes `notified`. 409 `illegal_state` if the city is not live, `duplicate` while a launch message for it waits for approval. The message carries no unsubscribe yet (GAP-MOD15-24); entries without a marketing opt-in are purged 30 days after it.',
  request: { ...withKey, body: json(AdminWaitlistNotifyLaunchSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'duplicate', 'dependency_unavailable'),
    202: {
      description: 'Sent for approval; nothing is sent yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminWaitlistInviteRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'waitlist.invite',
  method: 'post',
  path: '/cms/waitlist/{id}/invite',
  summary: 'Give a waitlist entry a closed-beta invite',
  description:
    'Rule 19: a single-use code, stored only as its hash, valid for `waitlist.invite_valid_days`; the entry becomes `invited` (`waitlist.invite.send`). Only a confirmed entry of a city in beta (409 `illegal_state` otherwise). **Nothing is sent yet**: the invite message (W09) is not seeded (GAP-MOD15-15), so the code is not delivered until it is. 503 while the invite life has no value (GAP-MOD15-11, TRX-101).',
  request: {
    params: AdminWaitlistIdParamsSchema,
    ...withKey,
    body: json(AdminBetaInviteSendSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'dependency_unavailable'),
    201: { description: 'The invite.', content: body(AdminBetaInviteSchema) },
  },
});

export const adminBetaInviteRevokeRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'waitlist.invite',
  method: 'post',
  path: '/cms/beta-invites/{id}/revoke',
  summary: 'Revoke a closed-beta invite',
  description:
    'A `sent` invite becomes `revoked` and its entry `confirmed` again, so it may be invited later (`waitlist.invite.revoke`). 409 `illegal_state` for a redeemed, expired or revoked invite.',
  request: {
    params: AdminWaitlistIdParamsSchema,
    ...withKey,
    body: json(AdminBetaInviteRevokeSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'dependency_unavailable'),
    200: { description: 'The revoked invite.', content: body(AdminBetaInviteSchema) },
  },
});
