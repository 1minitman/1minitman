// Careers (MOD-15-API-09 part a, P-0859; TRX-633): the website's job application and the admin's
// applications.
export { mountCareerApplyRoutes, type ApplyRouteDeps } from './http/apply-routes';
export {
  mountApplicationsAdminRoutes,
  type ApplicationsAdminDeps,
} from './http/applications-routes';
export { postgresApplyStore, type ApplyStore } from './infrastructure/apply-store';
export {
  CV_URL_SECONDS,
  postgresApplicationsStore,
  type ApplicationsStore,
} from './infrastructure/applications-store';
