import type { AdminMe } from '@1minitman/contracts';
import { adminMeRoute } from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { RateLimits } from '../../../platform/rate-limit';
import { mountSignInRoutes, type SignInRoutesDeps } from './sign-in-routes';

/** Sign-in as wired by the composition root; absent in tools and tests that do not sign in. */
export type AdminSignInWiring = Omit<SignInRoutesDeps, 'guards' | 'rateLimits'>;

/** Without wiring, every sign-in step refuses (the document still lists the operations). */
const unwired: AdminSignInWiring = {
  appEnv: 'local',
  pendingSeconds: 0,
  signIn: () => {
    const down = () => Promise.reject(new ProblemError('dependency_unavailable'));
    return {
      password: down,
      totp: down,
      recoveryCode: down,
      passkeyOptions: down,
      passkey: down,
    };
  },
  signOut: () => Promise.reject(new ProblemError('dependency_unavailable')),
  passkeyEnrolment: {
    options: () => Promise.reject(new ProblemError('dependency_unavailable')),
    verify: () => Promise.reject(new ProblemError('dependency_unavailable')),
  },
};

/** What the routes need from the module (`SurfaceDeps.adminAccess`). */
export interface AdminAccessRoutesDeps {
  guards: AdminGuards;
  readMe: (adminId: string) => Promise<AdminMe | null>;
  rateLimits: RateLimits;
  signIn?: AdminSignInWiring;
}

/** MOD-01 routes on the admin surface router (base path `/admin/v1`). */
export const mountAdminAccessRoutes = (router: Router, deps: AdminAccessRoutesDeps): Router => {
  router.use(adminMeRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminMeRoute, async (c) => {
    const me = await deps.readMe(currentAdmin(c).adminId);
    if (!me) throw new ProblemError('unauthenticated');
    return c.json(me, 200);
  });
  mountSignInRoutes(router, {
    ...(deps.signIn ?? unwired),
    guards: deps.guards,
    rateLimits: deps.rateLimits,
  });
  return router;
};
