import { adminSearchRoute } from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../auth/admin';
import { currentAdmin } from '../auth/admin';
import type { AppEnv } from '../http/context';
import type { Router } from '../http/router';
import { rateLimit, type RateLimits } from '../rate-limit';
import { parseSearchTypes, type AdminSearch } from './search';

/**
 * The policy the search route takes once its row is seeded (GAP-MOD00-81: account scope, 60 a
 * minute, in the next migration batch or through A32). Until the row exists nothing is counted
 * and nothing is logged; the contract declares no policy, because none is seeded yet.
 */
export const ADMIN_SEARCH_POLICY = 'admin.search';

export interface AdminSearchRouteDeps {
  guards: AdminGuards;
  rateLimits: RateLimits;
  search: AdminSearch;
}

/** `GET /admin/v1/search`: any signed-in admin; each type checks its own permission. */
export const mountAdminSearchRoute = (router: Router, deps: AdminSearchRouteDeps) => {
  const limited = rateLimit(deps.rateLimits, ADMIN_SEARCH_POLICY);
  router.use(adminSearchRoute.path, deps.guards.requireAdminSession());
  router.use(
    adminSearchRoute.path,
    createMiddleware<AppEnv>((c, next) =>
      deps.rateLimits.policies.get(ADMIN_SEARCH_POLICY) ? limited(c, next) : next(),
    ),
  );
  router.openapi(adminSearchRoute, async (c) => {
    const { q, types } = c.req.valid('query');
    const result = await deps.search.search(currentAdmin(c), q, parseSearchTypes(types));
    return c.json(result, 200);
  });
  return router;
};
