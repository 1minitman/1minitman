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
