import { QUEUE_COUNTS } from '@1minitman/contracts';
import { adminQueueCountsRoute } from '@1minitman/contracts/routes';
import type { Database } from '@1minitman/db';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Scope } from '../../admin-access';
import { escalationQueueCounts } from '../../meetups';
import { mediaQueueCounts } from '../../media-moderation';
import { appealQueueCounts } from '../../safety-appeals';
import { caseQueueCounts } from '../../safety-cases';
import { badgeQueueCounts } from '../../verification';

// `/admin/v1/queues/counts` (MOD-00-ADM-03, P-0893; [ADM A04]; coordinator, 24 Dec 2026): for each
// review queue whose read permission the admin holds, its open and overdue items in the admin's
// scope of that permission, counted by the queue's own store as its list counts them. A queue the
// admin cannot read is left out (no scope rows for it). Open to any of the five permissions.

export interface QueueCountRoutesDeps {
  guards: AdminGuards;
  /** The admin's scopes for a permission (`adminScopes`); none when it is not held. */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** The admin surface's database; absent (documents, other modules' tests): 503. */
  database?: Database;
  /** `appeals.sla_hours`, as A16 reads it. */
  appealSlaHours: () => Promise<number>;
}

type Counter = (
  database: Database,
  actor: { adminId: string; scopes: Scope[] },
  deps: QueueCountRoutesDeps,
) => Promise<{ open: number; overdue: number | null }>;

const COUNTERS: Record<(typeof QUEUE_COUNTS)[number]['queue'], Counter> = {
  badges: (database, actor) => badgeQueueCounts(database, actor),
  media: (database, actor) => mediaQueueCounts(database, actor),
  cases: (database, actor) => caseQueueCounts(database, actor),
  escalations: (database, actor) => escalationQueueCounts(database, actor),
  appeals: async (database, actor, deps) =>
    appealQueueCounts(database, actor, await deps.appealSlaHours()),
};

/** The permissions, `cases.read` last: the one the route documents (`requireAnyAdmin`). */
const PERMISSIONS = [
  ...QUEUE_COUNTS.map((item) => item.permission).filter(
    (permission) => permission !== 'cases.read',
  ),
  'cases.read',
];

export const mountQueueCountRoutes = (router: Router, deps: QueueCountRoutesDeps): Router => {
  router.on('GET', '/queues/counts', requireAnyAdmin(deps.guards, PERMISSIONS, { scoped: true }));
  router.openapi(adminQueueCountsRoute, async (c) => {
    const database = deps.database;
    if (!database) throw new ProblemError('dependency_unavailable');
    const { adminId } = currentAdmin(c);
    const items = [];
    for (const { queue, permission } of QUEUE_COUNTS) {
      const scopes = await deps.scopesOf(adminId, permission);
      if (scopes.length === 0) continue;
      const counted = await COUNTERS[queue](database, { adminId, scopes }, deps);
      items.push({ queue, ...counted });
    }
    return c.json({ items } as never, 200);
  });
  return router;
};
