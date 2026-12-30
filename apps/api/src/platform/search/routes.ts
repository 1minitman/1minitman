import { adminSearchPostRoute, adminSearchRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../errors';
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
  /**
   * P-1282 (GAP-MOD05-20): whether a term may hold contact details (the members module's
   * `isContactShaped`), so the deprecated GET refuses it rather than take it from a URL.
   */
  refuseInUrl?: (q: string) => boolean;
}

/** The deprecated GET's refusal of a contact-shaped term: 422, never repeating it. */
const notInUrl = () =>
  new ProblemError('validation', {
    errors: [
      {
        path: 'q',
        code: 'invalid_format',
        message: 'Search with POST /admin/v1/search: an e-mail or phone never travels in a URL.',
      },
    ],
  });

/**
 * `POST /admin/v1/search` and the deprecated `GET`: any signed-in admin; each type checks its own
 * permission. The session and the policy are mounted on the path, so they cover both methods.
 */
export const mountAdminSearchRoute = (router: Router, deps: AdminSearchRouteDeps) => {
  router.use(adminSearchRoute.path, deps.guards.requireAdminSession());
  // After the session: the policy counts per signed-in admin (scope `account`).
  router.use(adminSearchRoute.path, rateLimit(deps.rateLimits, ADMIN_SEARCH_POLICY));
  router.openapi(adminSearchRoute, async (c) => {
    const { q, types } = c.req.valid('query');
    if (deps.refuseInUrl?.(q)) throw notInUrl();
    const result = await deps.search.search(currentAdmin(c), q, parseSearchTypes(types));
    return c.json(result, 200);
  });
  router.openapi(adminSearchPostRoute, async (c) => {
    const { q, types } = c.req.valid('json');
    const result = await deps.search.search(currentAdmin(c), q, parseSearchTypes(types));
    c.header('Cache-Control', 'no-store');
    return c.json(result, 200);
  });
  return router;
};
