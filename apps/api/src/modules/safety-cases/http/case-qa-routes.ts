import { adminCaseQaRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent } from '../../../platform/idempotency';
import { CASES_ASSIGN } from './case-routes';
import { caseActor, extrasOf, type CaseExtrasRoutesDeps } from './case-watch-routes';

// `POST /admin/v1/cases/{id}/qa` (MOD-09-API-06b, P-0490; GAP-MOD09-06, GAP-MOD09-22, TRX-026;
// [ADM A14], v3.4 A26): a QA verdict on a decided case sampled for QA, under `cases.assign`.
// Audited `case.qa`; the answer is the case's detail, read after the verdict commits.

export const mountCaseQaRoutes = (router: Router, deps: CaseExtrasRoutesDeps): Router => {
  router.on(
    'POST',
    '/cases/:id/qa',
    deps.guards.requireAdmin(CASES_ASSIGN, { scoped: true }),
    idempotent(deps.idempotency),
  );

  router.openapi(adminCaseQaRoute, async (c) => {
    const extras = extrasOf(deps);
    if (!deps.cases) throw new ProblemError('dependency_unavailable');
    const input = c.req.valid('json');
    const caseId = c.req.valid('param').id;
    const actor = await caseActor(c, deps, CASES_ASSIGN, input.reason);
    await extras.qa(actor, caseId, { verdict: input.verdict, qa_reason: input.qa_reason });
    return c.json((await deps.cases.detail(actor, caseId)) as never, 200);
  });
  return router;
};
