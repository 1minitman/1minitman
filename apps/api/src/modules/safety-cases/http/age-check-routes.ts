import { adminAgeCheckDecideRoute, adminCaseAgeCheckRoute } from '@1minitman/contracts/routes';
import type { Router } from '../../../platform/http/router';
import { idempotent } from '../../../platform/idempotency';
import { CASES_CLAIM } from './case-routes';
import { caseActor, extrasOf, type CaseExtrasRoutesDeps } from './case-watch-routes';

// The console's age check (MOD-09-API-06b, P-0490; rule 19, [OD-33]; GAP-MOD09-06, GAP-MOD09-22,
// TRX-026, TRX-282): `POST /admin/v1/cases/{id}/age-check` asks a possible minor for an ID and
// `POST /admin/v1/age-checks/{id}/decide` decides it, both under `cases.claim` (a reason each).

export const mountAgeCheckRoutes = (router: Router, deps: CaseExtrasRoutesDeps): Router => {
  router.on(
    'POST',
    ['/cases/:id/age-check', '/age-checks/:id/decide'],
    deps.guards.requireAdmin(CASES_CLAIM, { scoped: true }),
    idempotent(deps.idempotency),
  );

  router.openapi(adminCaseAgeCheckRoute, async (c) => {
    const extras = extrasOf(deps);
    const input = c.req.valid('json');
    const view = await extras.requestAgeCheck(
      await caseActor(c, deps, CASES_CLAIM, input.reason),
      c.req.valid('param').id,
      { reason_code: input.reason_code, member_message_key: input.member_message_key },
    );
    return c.json(view as never, 200);
  });

  router.openapi(adminAgeCheckDecideRoute, async (c) => {
    const extras = extrasOf(deps);
    const input = c.req.valid('json');
    const answer = await extras.decideAgeCheck(
      await caseActor(c, deps, CASES_CLAIM, input.reason),
      c.req.valid('param').id,
      input.result,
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
    return c.json(answer.ageCheck as never, 200);
  });
  return router;
};
