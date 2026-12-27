import { adminNetworkWafRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { WafReads } from '../application/waf-reads';

// `/admin/v1/network/waf` (MOD-17-API-06, P-1120; plan §4.1, rules 1, 16 and 18; [ADM A32]):
// `network.read`, no reason, no step-up; a read, so not audited.

const READ = 'network.read';

export interface WafRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503 after its guard. */
  waf?: WafReads;
}

export const mountWafRoutes = (router: Router, deps: WafRoutesDeps): Router => {
  router.on('GET', '/network/waf', deps.guards.requireAdmin(READ));
  router.openapi(adminNetworkWafRoute, async (c) => {
    if (!deps.waf) throw new ProblemError('dependency_unavailable');
    return c.json(await deps.waf.status(), 200);
  });
  return router;
};
