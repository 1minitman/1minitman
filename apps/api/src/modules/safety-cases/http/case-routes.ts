import {
  adminCaseAssignRoute,
  adminCaseClaimNextRoute,
  adminCaseClaimRoute,
  adminCaseDecideRoute,
  adminCaseGetRoute,
  adminCaseLadderRoute,
  adminCaseListRoute,
  adminCaseReasonsRoute,
  adminCaseReleaseRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { CaseActor, SafetyCases } from '../application/ports';

// `/admin/v1` A14 cases (MOD-09-API-06, P-0487; plan §4.1, rules 13–15, 18–21; [ADM A14];
// TRX-026, TRX-279): list, detail, claim next, claim, release, assign, decide. Each guard runs its
// permission as a scoped one; the service matches the row against the admin's scopes (404 outside
// them, rule 15) and lists filter by scope in the query.

export const CASES_READ = 'cases.read';
export const CASES_CLAIM = 'cases.claim';
export const CASES_ASSIGN = 'cases.assign';
/** P-0819: the safety macro editor picks a reason code and decision from the same list. */
export const MACROS_MANAGE = 'macros.manage';
/** P-0827: a report's resolution code is an active sanction reason from the same list. */
export const REPORTS_ACTION = 'reports.action';
/** `GET /cases/reasons` (P-0807), a fixed path under `/cases/:id`. */
const CASE_REASONS_SEGMENT = 'reasons';

export interface CaseRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  cases?: SafetyCases;
}

export const mountCaseRoutes = (router: Router, deps: CaseRoutesDeps): Router => {
  const guard = (permission: string) => deps.guards.requireAdmin(permission, { scoped: true });
  const write = (permission: string) => [guard(permission), idempotent(deps.idempotency)] as const;
  // P-0807: deciding needs the reasons, so they are open to cases.claim alone; P-0819: so is the
  // safety macro editor, so macros.manage too; P-0827: and a report's resolution code, so
  // reports.action (any one; cases.claim last, the route's documented permission:
  // requireAnyAdmin answers the last refusal). The path also matches `/cases/:id`, whose read
  // guard skips it: each route runs its own guard.
  const readGuard = guard(CASES_READ);
  router.on(
    'GET',
    '/cases/reasons',
    requireAnyAdmin(deps.guards, [MACROS_MANAGE, REPORTS_ACTION, CASES_CLAIM], { scoped: true }),
  );
  router.on('GET', '/cases', readGuard);
  router.on('GET', '/cases/:id', async (c, next) =>
    c.req.param('id') === CASE_REASONS_SEGMENT ? next() : readGuard(c, next),
  );
  router.on(
    'POST',
    ['/cases/claim-next', '/cases/:id/claim', '/cases/:id/release', '/cases/:id/decide'],
    ...write(CASES_CLAIM),
  );
  router.on('POST', '/cases/:id/assign', ...write(CASES_ASSIGN));
  // P-1200 (GAP-MOD09-89): the ladder's suggestion is for deciding, so cases.claim.
  router.on('GET', '/cases/:id/ladder', guard(CASES_CLAIM));

  const service = (): SafetyCases => {
    if (!deps.cases) throw new ProblemError('dependency_unavailable');
    return deps.cases;
  };
  const actor = async (
    c: Context<AppEnv>,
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

  router.openapi(adminCaseListRoute, async (c) => {
    const cases = service();
    return c.json(
      (await cases.list(await actor(c, CASES_READ), c.req.valid('query'))) as never,
      200,
    );
  });

  // Before `/cases/{id}`, whose id would refuse "reasons".
  router.openapi(adminCaseReasonsRoute, async (c) =>
    c.json((await service().reasons()) as never, 200),
  );

  router.openapi(adminCaseLadderRoute, async (c) => {
    const cases = service();
    return c.json(
      (await cases.ladder(await actor(c, CASES_CLAIM), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminCaseGetRoute, async (c) => {
    const cases = service();
    return c.json(
      (await cases.detail(await actor(c, CASES_READ), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminCaseClaimNextRoute, async (c) => {
    const cases = service();
    const input = c.req.valid('json');
    return c.json(
      (await cases.claimNext(await actor(c, CASES_CLAIM, input.reason), input)) as never,
      200,
    );
  });

  router.openapi(adminCaseClaimRoute, async (c) => {
    const cases = service();
    const { reason } = c.req.valid('json');
    return c.json(
      (await cases.claim(await actor(c, CASES_CLAIM, reason), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminCaseReleaseRoute, async (c) => {
    const cases = service();
    const { reason } = c.req.valid('json');
    return c.json(
      (await cases.release(await actor(c, CASES_CLAIM, reason), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminCaseAssignRoute, async (c) => {
    const cases = service();
    const input = c.req.valid('json');
    return c.json(
      (await cases.assign(
        await actor(c, CASES_ASSIGN, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminCaseDecideRoute, async (c) => {
    const cases = service();
    const input = c.req.valid('json');
    const answer = await cases.decide(
      await actor(c, CASES_CLAIM, input.reason),
      c.req.valid('param').id,
      input,
    );
    if (answer.kind === 'pending_approval') {
      return c.json(
        {
          approval_id: answer.approvalId,
          status: 'pending' as const,
          expires_at: answer.expiresAt,
        } as never,
        202,
      );
    }
    return c.json(answer.case as never, 200);
  });

  return router;
};
