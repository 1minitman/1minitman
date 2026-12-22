import {
  adminNetworkRollupsRoute,
  adminNetworkSamplesRoute,
  adminNetworkTopRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { bucketFor, rangeProblem } from '../domain/traffic';
import type { TrafficStore } from '../infrastructure/traffic-store';

// `/admin/v1/network/rollups`, `/samples` and `/top` (MOD-17-API-03a, P-0844; plan §4.1). Each
// needs `network.read` and is not audited (reads). The range is checked against
// `network.max_range_days` before any table is read.

const READ = 'network.read';

export interface TrafficRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  traffic?: TrafficStore;
}

export const mountTrafficRoutes = (router: Router, deps: TrafficRoutesDeps): Router => {
  router.on(
    'GET',
    ['/network/rollups', '/network/samples', '/network/top'],
    deps.guards.requireAdmin(READ),
  );

  /** The store, once the range is known to be readable. */
  const checked = async (range: { from: string; to: string }) => {
    if (!deps.traffic) throw new ProblemError('dependency_unavailable');
    const maxDays = await deps.traffic.maxRangeDays();
    if (maxDays === null) throw new ProblemError('dependency_unavailable');
    const from = new Date(range.from);
    const to = new Date(range.to);
    const problem = rangeProblem(from, to, maxDays);
    if (problem) {
      throw new ProblemError('validation', {
        errors: [{ path: 'to', code: 'out_of_range', message: problem }],
      });
    }
    return { traffic: deps.traffic, from, to };
  };

  router.openapi(adminNetworkRollupsRoute, async (c) => {
    const query = c.req.valid('query');
    const { traffic, from, to } = await checked(query);
    return c.json(await traffic.rollups(query, bucketFor(from, to)), 200);
  });

  router.openapi(adminNetworkSamplesRoute, async (c) => {
    const query = c.req.valid('query');
    const { traffic } = await checked(query);
    return c.json(await traffic.samples(query), 200);
  });

  router.openapi(adminNetworkTopRoute, async (c) => {
    const query = c.req.valid('query');
    const { traffic } = await checked(query);
    return c.json(await traffic.top(query), 200);
  });

  return router;
};
