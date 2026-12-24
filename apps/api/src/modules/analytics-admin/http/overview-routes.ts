import { adminOverviewRoute } from '@1minitman/contracts/routes';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { buildOverview, OVERVIEW_PERMISSIONS, type OverviewPorts } from '../application/overview';

// `/admin/v1/overview` (MOD-18-API-03, P-0970, TRX-745; [ADM A33]): open to any of the tiles'
// permissions, each tile then built only in its own permission's scope (rule 13). A read: no audit
// row, no analytics event (plan §4.1).

export interface OverviewRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  overview?: OverviewPorts;
}

/** The permissions, `analytics.read` last: the one the route documents (`requireAnyAdmin`). */
const PERMISSIONS = [
  ...OVERVIEW_PERMISSIONS.filter((p) => p !== 'analytics.read'),
  'analytics.read',
];

export const mountOverviewRoutes = (router: Router, deps: OverviewRoutesDeps): Router => {
  router.on('GET', '/overview', requireAnyAdmin(deps.guards, PERMISSIONS, { scoped: true }));
  router.openapi(adminOverviewRoute, async (c) => {
    if (!deps.overview) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await buildOverview(deps.overview, currentAdmin(c).adminId, c.req.valid('query'))) as never,
      200,
    );
  });
  return router;
};
