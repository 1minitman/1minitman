import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminQueueCountListSchema } from '../schemas/admin-queue-counts';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/queues/counts` (MOD-00-ADM-03, P-0893): A04's queue counts.

const body = <T>(schema: T) => ({ 'application/json': { schema } });

export const adminQueueCountsRoute = createRoute({
  tags: ['Admin queue counts'],
  security: ADMIN_SESSION_SECURITY,
  // Any one of the queues' read permissions (`requireAnyAdmin`); `cases.read` is documented last.
  [ADMIN_PERMISSION_EXTENSION]: 'cases.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/queues/counts',
  summary: 'Open and overdue items per review queue',
  description:
    "A04's queue counts, under any of `badges.review` (A12), `media.moderate` (A13), `cases.read` (A14), `safety.escalations` (A15) or `appeals.decide` (A16): for each queue whose permission the admin holds, the items still open and those past their due time, in the admin's scope for that permission and counted as that queue's list counts them. A queue the admin cannot read is left out. The safety desk has no due time: its `overdue` is null.",
  responses: {
    ...problemResponses(
      ...([
        ...ADMIN_SESSION_PROBLEMS,
        'permission',
        'reauth_required',
      ] as const satisfies readonly ProblemCode[]),
    ),
    200: { description: 'The counts.', content: body(AdminQueueCountListSchema) },
  },
});
