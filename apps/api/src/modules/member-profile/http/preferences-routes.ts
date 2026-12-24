import {
  answersGetRoute,
  answersPutRoute,
  discoveryCountRoute,
  discoveryDraftCountRoute,
  preferencesGetRoute,
  preferencesPutRoute,
  preferenceSetsRoute,
  profileSetsRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { PreferencesService } from '../application/preferences';

export interface PreferencesRoutesDeps {
  guards: MemberGuards;
  preferences?: PreferencesService;
  /** `discovery.count` on both counts (P-0731, migration 0215). */
  rateLimits: RateLimits;
}

/**
 * `PUT /v1/me/answers`, `PUT /v1/me/preferences` and `GET /v1/discovery/count` (MOD-04-API-02).
 * Active and restricted members (the default guard). Neither write takes `If-Match`: each replaces
 * what it names ("natural (replace)", plan §4.1).
 */
export const mountPreferencesRoutes = (router: Router, deps: PreferencesRoutesDeps): Router => {
  router.use('/me/answers', deps.guards.requireMember());
  router.use('/me/preferences', deps.guards.requireMember());
  router.use('/me/preference-sets', deps.guards.requireMember());
  router.use('/me/profile-sets', deps.guards.requireMember());
  router.use('/discovery/count', deps.guards.requireMember());
  // Both counts, saved and draft, share one budget (GAP-MOD07-44).
  router.use('/discovery/count', rateLimit(deps.rateLimits, 'discovery.count'));
  const service = () => {
    if (!deps.preferences) throw new ProblemError('dependency_unavailable');
    return deps.preferences;
  };

  router.openapi(answersPutRoute, async (c) => {
    const saved = await service().saveAnswers(
      currentMember(c).memberId,
      c.req.valid('json').answers,
    );
    return c.json(saved, 200);
  });

  router.openapi(preferencesPutRoute, async (c) => {
    const saved = await service().savePreferences(currentMember(c).memberId, c.req.valid('json'));
    return c.json(saved as never, 200);
  });

  router.openapi(preferencesGetRoute, async (c) =>
    c.json((await service().preferences(currentMember(c).memberId)) as never, 200),
  );

  // P3's sections (P-0779, GAP-MOD04-49): per member, as consent-gated sets depend on them.
  router.openapi(preferenceSetsRoute, async (c) =>
    c.json(await service().preferenceSets(currentMember(c).memberId), 200),
  );

  // P1, P2 and P4's sections and the saved answers read back (P-0925, GAP-MOD04-53).
  router.openapi(profileSetsRoute, async (c) =>
    c.json(await service().profileSets(currentMember(c).memberId), 200),
  );
  router.openapi(answersGetRoute, async (c) =>
    c.json(await service().answers(currentMember(c).memberId), 200),
  );

  router.openapi(discoveryCountRoute, async (c) =>
    c.json(await service().discoveryCount(currentMember(c).memberId), 200),
  );

  // A read: no Idempotency-Key; never cached, as the answer follows the pool.
  router.openapi(discoveryDraftCountRoute, async (c) => {
    const counted = await service().discoveryCount(
      currentMember(c).memberId,
      c.req.valid('json') as never,
    );
    c.header('Cache-Control', 'no-store');
    return c.json(counted, 200);
  });

  return router;
};
