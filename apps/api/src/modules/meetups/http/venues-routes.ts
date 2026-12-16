import { venuesSearchRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { VenuesSearch } from '../application/venues';

// EV2's venue search (MOD-13-API-02, P-0549). The other Meet-ups routes stay docs-only until
// their tasks (MOD-13-API-03 to -07) mount them.

export interface VenuesRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  venues?: VenuesSearch;
}

/** `GET /v1/venues`. */
export const mountVenuesRoutes = (router: Router, deps: VenuesRoutesDeps): Router => {
  router.on('GET', '/venues', deps.guards.requireMember());
  router.openapi(venuesSearchRoute, async (c) => {
    if (!deps.venues) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await deps.venues.search(currentMember(c).memberId, c.req.valid('query'))) as never,
      200,
    );
  });
  return router;
};
