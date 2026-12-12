import {
  answersPutRoute,
  discoveryCountRoute,
  preferencesPutRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { PreferencesService } from '../application/preferences';

export interface PreferencesRoutesDeps {
  guards: MemberGuards;
  preferences?: PreferencesService;
}

/**
 * `PUT /v1/me/answers`, `PUT /v1/me/preferences` and `GET /v1/discovery/count` (MOD-04-API-02).
 * Active and restricted members (the default guard). Neither write takes `If-Match`: each replaces
 * what it names ("natural (replace)", plan §4.1).
 */
export const mountPreferencesRoutes = (router: Router, deps: PreferencesRoutesDeps): Router => {
  router.use('/me/answers', deps.guards.requireMember());
  router.use('/me/preferences', deps.guards.requireMember());
  router.use('/discovery/count', deps.guards.requireMember());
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

  router.openapi(discoveryCountRoute, async (c) =>
    c.json(await service().discoveryCount(currentMember(c).memberId), 200),
  );

  return router;
};
