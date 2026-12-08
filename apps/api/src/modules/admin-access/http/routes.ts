import type { AdminMe } from '@1minitman/contracts';
import { adminMeRoute } from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { RateLimits } from '../../../platform/rate-limit';
import type { OwnAccount } from '../application/own-account';
import { mountOwnAccountRoutes } from './own-account-routes';
import { mountSignInRoutes, type SignInRoutesDeps } from './sign-in-routes';

/** Sign-in as wired by the composition root; absent in tools and tests that do not sign in. */
export type AdminSignInWiring = Omit<SignInRoutesDeps, 'guards' | 'rateLimits'> & {
  ownAccount: OwnAccount;
};

/** One refusal for every unwired step. */
const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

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
      acceptInvite: down,
    };
  },
  signOut: () => Promise.reject(new ProblemError('dependency_unavailable')),
  ownAccount: {
    setPassword: () => Promise.reject(new ProblemError('dependency_unavailable')),
    startTotp: () => Promise.reject(new ProblemError('dependency_unavailable')),
    confirmTotp: () => Promise.reject(new ProblemError('dependency_unavailable')),
    removeFactor: () => Promise.reject(new ProblemError('dependency_unavailable')),
    regenerateRecoveryCodes: () => Promise.reject(new ProblemError('dependency_unavailable')),
  },
  passkeyEnrolment: {
    options: down,
    verify: down,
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
  const wiring = deps.signIn ?? unwired;
  mountSignInRoutes(router, { ...wiring, guards: deps.guards, rateLimits: deps.rateLimits });
  mountOwnAccountRoutes(router, { guards: deps.guards, ownAccount: wiring.ownAccount });
  return router;
};
