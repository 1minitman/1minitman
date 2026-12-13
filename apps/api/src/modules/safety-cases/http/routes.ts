import type { Router } from '../../../platform/http/router';
import { mountCaseRoutes, type CaseRoutesDeps } from './case-routes';

// The A14 route registrar (MOD-09-API-06, P-0487). `surfaces/index.ts` calls only this. Each task
// that adds A14 routes mounts its own file here with one line (P-0490: watch, age check, QA).

export type SafetyCaseRoutesDeps = CaseRoutesDeps;

export const mountSafetyCaseRoutes = (router: Router, deps: SafetyCaseRoutesDeps): Router => {
  mountCaseRoutes(router, deps);
  return router;
};
