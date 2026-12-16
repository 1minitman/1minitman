import type { Router } from '../../../platform/http/router';
import { mountAgeCheckRoutes } from './age-check-routes';
import { mountCaseQaRoutes } from './case-qa-routes';
import { mountCaseRoutes } from './case-routes';
import { mountCaseWatchRoutes, type CaseExtrasRoutesDeps } from './case-watch-routes';

// The A14 route registrar (MOD-09-API-06, P-0487). `surfaces/index.ts` calls only this. Each task
// that adds A14 routes mounts its own file here with one line (P-0490: watch, age check, QA).

export type SafetyCaseRoutesDeps = CaseExtrasRoutesDeps;

export const mountSafetyCaseRoutes = (router: Router, deps: SafetyCaseRoutesDeps): Router => {
  mountCaseRoutes(router, deps);
  mountCaseWatchRoutes(router, deps);
  mountCaseQaRoutes(router, deps);
  mountAgeCheckRoutes(router, deps);
  return router;
};
