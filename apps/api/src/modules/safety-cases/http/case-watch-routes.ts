import { adminCaseUnwatchRoute, adminCaseWatchRoute } from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { CaseExtras } from '../application/case-extras';
import type { CaseActor } from '../application/ports';
import { CASES_READ, type CaseRoutesDeps } from './case-routes';

// `/admin/v1/cases/{id}/watch` (MOD-09-API-06b, P-0490; GAP-MOD09-06, TRX-026; [ADM A14] A47):
// watch or stop watching a case in scope (404 outside it, rule 15). Audited `case.watch` or
// `case.unwatch`, as every admin write is (MOD-01 rule 37), though no member data changes.

export interface CaseExtrasRoutesDeps extends CaseRoutesDeps {
  /** Absent (documents, tests of other modules): every route answers 503. */
  caseExtras?: CaseExtras;
}

/** The caller as a `CaseActor` for `permission`, with the reason the body gives (if any). */
export const caseActor = async (
  c: Context<AppEnv>,
  deps: CaseRoutesDeps,
  permission: string,
  reason?: string,
): Promise<CaseActor> => {
  const admin = currentAdmin(c);
  return {
    context: auditContextFrom(c, { permissionKey: permission, reason }),
    adminId: admin.adminId,
    scopes: await deps.scopesOf(admin.adminId, permission),
  };
};

/** The watch and QA service, or 503 when the module runs without it. */
export const extrasOf = (deps: CaseExtrasRoutesDeps): CaseExtras => {
  if (!deps.caseExtras) throw new ProblemError('dependency_unavailable');
  return deps.caseExtras;
};

export const mountCaseWatchRoutes = (router: Router, deps: CaseExtrasRoutesDeps): Router => {
  const guard = deps.guards.requireAdmin(CASES_READ, { scoped: true });
  router.on(['PUT', 'DELETE'], '/cases/:id/watch', guard, idempotent(deps.idempotency));

  for (const [route, watching] of [
    [adminCaseWatchRoute, true],
    [adminCaseUnwatchRoute, false],
  ] as const) {
    router.openapi(route, async (c) => {
      const extras = extrasOf(deps);
      const answer = await extras.watch(
        await caseActor(c, deps, CASES_READ),
        c.req.valid('param').id,
        watching,
      );
      return c.json(answer, 200);
    });
  }
  return router;
};
