import { publicShareRoute } from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { SharePage } from '../application/share-page';

// GET /public/v1/share/{token} (MOD-13-API-06, P-0577): `share.read` per IP (0141, against token
// guessing), and `Cache-Control: no-store` on every answer, the page and its 404 alike (rule 19).

export interface ShareRoutesDeps {
  rateLimits: RateLimits;
  /** Absent (documents, tests of other modules): the route answers 503. */
  page?: SharePage;
}

const noStore = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

export const mountShareRoutes = (router: Router, deps: ShareRoutesDeps): Router => {
  router.on('GET', '/share/:token', noStore, rateLimit(deps.rateLimits, 'share.read'));
  router.openapi(publicShareRoute, async (c) => {
    if (!deps.page) throw new ProblemError('dependency_unavailable');
    return c.json((await deps.page.read(c.req.valid('param').token)) as never, 200);
  });
  return router;
};
