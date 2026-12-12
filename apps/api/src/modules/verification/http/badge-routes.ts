import {
  badgeOverviewRoute,
  vibeSuggestionsRoute,
  vibesPutRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { BadgeStore } from '../infrastructure/badge-store';

// `/v1` B0 and B7 (MOD-06-API-02, P-0410, TRX-221; plan §4.1): the overview, the member's vibes
// and their suggestions. Active and restricted members (the default guard).

export interface BadgeRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  badge?: BadgeStore;
}

export const mountBadgeRoutes = (router: Router, deps: BadgeRoutesDeps): Router => {
  const need = () => {
    if (!deps.badge) throw new ProblemError('dependency_unavailable');
    return deps.badge;
  };
  const member = deps.guards.requireMember();
  router.on('GET', '/badge', member);
  router.on(['GET', 'PUT'], ['/me/vibes', '/me/vibes/suggestions'], member);

  router.openapi(badgeOverviewRoute, async (c) =>
    c.json((await need().overview(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(vibesPutRoute, async (c) =>
    c.json((await need().putVibes(currentMember(c).memberId, c.req.valid('json'))) as never, 200),
  );
  router.openapi(vibeSuggestionsRoute, async (c) =>
    c.json((await need().vibeSuggestions(currentMember(c).memberId)) as never, 200),
  );
  return router;
};
