// MOD-18-API-04b (P-0607, TRX-392): the `/admin/v1/analytics` A34 tabs (funnel, retention,
// matching, safety, markets) over P-0606's reads. The admin surface mounts them with
// `mountAdminAnalyticsRoutes`.

export type { AdminAnalytics } from './application/ports';
export {
  ANALYTICS_READ,
  mountAdminAnalyticsRoutes,
  type AdminAnalyticsRoutesDeps,
} from './http/analytics-routes';
export {
  adminAnalyticsOver,
  postgresAdminAnalytics,
  readOnlyReader,
  type AnalyticsReader,
} from './infrastructure/postgres-analytics';
// MOD-18-API-03 (P-0970, TRX-745): the A33 overview.
export {
  buildOverview,
  figure,
  OVERVIEW_PERMISSIONS,
  type OverviewPorts,
} from './application/overview';
export { mountOverviewRoutes, type OverviewRoutesDeps } from './http/overview-routes';
// MOD-18-API-07 (P-0980, TRX-755): the A34 installs CSV import.
export {
  createInstallsImport,
  INSTALLS_IMPORT_ACTION,
  type InstallsImport,
} from './infrastructure/installs-store';
export {
  INSTALLS_IMPORT_PERMISSION,
  mountInstallsRoutes,
  type InstallsRoutesDeps,
} from './http/installs-routes';
