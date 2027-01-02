import { adminNetworkEdgeTrafficRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rangeProblem } from '../../network-traffic';
import type { EdgeTrafficReads } from '../application/edge-traffic-reads';

// `/admin/v1/network/edge-traffic` (GAP-MOD17-02, P-1474; plan §4.1; [ADM A32] Aggregates):
// `network.read`, not audited (a read). The range is checked against `network.max_range_days`, as
// the rollups are, before Cloudflare is asked.

const READ = 'network.read';

export interface EdgeTrafficRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503 after its guard. */
  edge?: { reads: EdgeTrafficReads; maxRangeDays: () => Promise<number | null> };
}

export const mountEdgeTrafficRoutes = (router: Router, deps: EdgeTrafficRoutesDeps): Router => {
  router.on('GET', '/network/edge-traffic', deps.guards.requireAdmin(READ));
  router.openapi(adminNetworkEdgeTrafficRoute, async (c) => {
    if (!deps.edge) throw new ProblemError('dependency_unavailable');
    const query = c.req.valid('query');
    const maxDays = await deps.edge.maxRangeDays();
    if (maxDays === null) throw new ProblemError('dependency_unavailable');
    const problem = rangeProblem(new Date(query.from), new Date(query.to), maxDays);
    if (problem) {
      throw new ProblemError('validation', {
        errors: [{ path: 'to', code: 'out_of_range', message: problem }],
      });
    }
    return c.json(await deps.edge.reads.read(query), 200);
  });
  return router;
};
