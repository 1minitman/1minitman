import { adminSearchRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../auth/admin';
import { currentAdmin } from '../auth/admin';
import type { Router } from '../http/router';
import { rateLimit, type RateLimits } from '../rate-limit';
import { parseSearchTypes, type AdminSearch } from './search';

/**
 * The search route's policy: 60 searches a minute per admin, seeded by migration 0028
 * (GAP-MOD00-81). Its limits come from the row, so an edit through A32 applies without a restart.
 */
export const ADMIN_SEARCH_POLICY = 'admin.search';

export interface AdminSearchRouteDeps {
  guards: AdminGuards;
  rateLimits: RateLimits;
  search: AdminSearch;
}

/** `GET /admin/v1/search`: any signed-in admin; each type checks its own permission. */
export const mountAdminSearchRoute = (router: Router, deps: AdminSearchRouteDeps) => {
  router.use(adminSearchRoute.path, deps.guards.requireAdminSession());
  // After the session: the policy counts per signed-in admin (scope `account`).
  router.use(adminSearchRoute.path, rateLimit(deps.rateLimits, ADMIN_SEARCH_POLICY));
  router.openapi(adminSearchRoute, async (c) => {
    const { q, types } = c.req.valid('query');
    const result = await deps.search.search(currentAdmin(c), q, parseSearchTypes(types));
    return c.json(result, 200);
  });
  return router;
};
