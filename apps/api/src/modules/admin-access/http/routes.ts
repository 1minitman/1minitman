import type { AdminMe } from '@1minitman/contracts';
import { adminMeRoute } from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';

/** What the routes need from the module (`SurfaceDeps.adminAccess`). */
export interface AdminAccessRoutesDeps {
  guards: AdminGuards;
  readMe: (adminId: string) => Promise<AdminMe | null>;
}

/** MOD-01 routes on the admin surface router (base path `/admin/v1`). */
export const mountAdminAccessRoutes = (router: Router, deps: AdminAccessRoutesDeps): Router => {
  router.use(adminMeRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminMeRoute, async (c) => {
    const me = await deps.readMe(currentAdmin(c).adminId);
    if (!me) throw new ProblemError('unauthenticated');
    return c.json(me, 200);
  });
  return router;
};
