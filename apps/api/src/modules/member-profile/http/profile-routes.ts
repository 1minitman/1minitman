import { profilePatchRoute } from '@1minitman/contracts/routes';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import type { Router } from '../../../platform/http/router';
import type { ProfileService } from '../application/profile';

export interface ProfileRoutesDeps {
  guards: MemberGuards;
  profile?: ProfileService;
}

/** `PATCH /v1/me/profile` (MOD-04-API-01). Active and restricted members (the default guard). */
export const mountProfileRoutes = (router: Router, deps: ProfileRoutesDeps): Router => {
  router.use('/me/profile', deps.guards.requireMember(), requireIfMatch());

  router.openapi(profilePatchRoute, async (c) => {
    if (!deps.profile) throw new ProblemError('dependency_unavailable');
    const token = expectedVersion(c);
    // A tag that is not a version number names no version the profile ever had: stale.
    const expected = /^\d{1,9}$/.test(token) ? Number(token) : -1;
    const profile = await deps.profile.update(
      currentMember(c).memberId,
      expected,
      c.req.valid('json'),
    );
    setETag(c, String(profile.version));
    return c.json(profile as never, 200);
  });

  return router;
};
