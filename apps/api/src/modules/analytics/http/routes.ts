import { eventBatchRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { EventIngest } from '../application/ingest';

/** What `POST /v1/events` needs; without `ingest` it answers 503 after its guards. */
export interface EventRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  ingest?: EventIngest;
}

/**
 * `POST /v1/events` (MOD-18-API-02). A signed-in member only (rule 3): an anonymous batch gets
 * 401. `events.user` counts batches per account; it is not seeded until the owner gives its value
 * (GAP-MOD18-18), and an unseeded policy is logged and not enforced.
 */
export const mountEventRoutes = (router: Router, deps: EventRoutesDeps): Router => {
  router.on(
    'POST',
    '/events',
    deps.guards.requireMember({ allow: ['onboarding', 'active', 'restricted'] }),
  );
  router.on('POST', '/events', rateLimit(deps.rateLimits, 'events.user'));
  router.openapi(eventBatchRoute, async (c) => {
    if (!deps.ingest) throw new ProblemError('dependency_unavailable');
    const counts = await deps.ingest.ingest(currentMember(c), c.req.valid('json').events);
    return c.json(counts, 200);
  });
  return router;
};
