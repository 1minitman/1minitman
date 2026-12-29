import { memberPlansRoute, publicPlansRoute } from '@1minitman/contracts/routes';
import { cacheFor } from '../../../platform/http/cache';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { matchesIfNoneMatch } from '../../translations';
import type { Plans } from '../application/plans';

/** Stands in where no plans source is wired: the route is declared and answers 503. */
export const unwiredPlans: Plans = {
  member: () => Promise.reject(new ProblemError('dependency_unavailable')),
  public: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

/** `GET /v1/plans` (member surface) or `GET /public/v1/plans` (public surface). */
export const mountPlanRoutes = (
  router: Router,
  surface: 'member' | 'public',
  plans: Plans,
): Router => {
  if (surface === 'member') {
    router.openapi(memberPlansRoute, async (c) => {
      const out = await plans.member();
      c.header('ETag', out.etag);
      cacheFor(c, out.cacheControl);
      if (matchesIfNoneMatch(c.req.header('if-none-match'), out.etag)) return c.body(null, 304);
      return c.json(out.body, 200);
    });
    return router;
  }
  router.openapi(publicPlansRoute, async (c) => {
    const out = await plans.public();
    c.header('ETag', out.etag);
    cacheFor(c, out.cacheControl);
    if (matchesIfNoneMatch(c.req.header('if-none-match'), out.etag)) return c.body(null, 304);
    return c.json(out.body, 200);
  });
  return router;
};
