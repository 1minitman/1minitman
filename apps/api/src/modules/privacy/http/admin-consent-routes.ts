import { adminPrivacyConsentsRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { AdminConsentReads } from '../application/ports';

// `GET /admin/v1/privacy/consents` (MOD-16-API-02; plan §4.1 admin table; [ADM A36] Consents).
// `privacy.requests` is global only ([SQL] `admin_permissions.allowed_scopes` default; no scope
// row in [ADM App. A]), so the guard is not scoped: a country- or city-scoped grant never passes
// (MOD-01 rule 2). Its seeded `requires_reauth` makes the guard ask for a fresh step-up.

const PERMISSION = 'privacy.requests';

export interface AdminConsentRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503 after its guard. */
  reads?: AdminConsentReads;
}

export const mountAdminConsentRoutes = (router: Router, deps: AdminConsentRoutesDeps): Router => {
  router.on('GET', '/privacy/consents', deps.guards.requireAdmin(PERMISSION));

  router.openapi(adminPrivacyConsentsRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    const { user_id, kind, limit, cursor } = c.req.valid('query');
    const result = await deps.reads.read({
      limit,
      ...(user_id ? { userId: user_id.toLowerCase() } : {}),
      ...(kind ? { kind } : {}),
      ...(cursor ? { cursor } : {}),
    });
    if (!result.ok) throw new ProblemError(result.code);
    return c.json(result.value, 200);
  });

  return router;
};
