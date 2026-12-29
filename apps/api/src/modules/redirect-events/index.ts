// `/get` and QR redirect counts from the website edge (MOD-15-API-10, P-0852; TRX-626, TRX-639).
export {
  redirectBatchHash,
  SIGNATURE_WINDOW_SECONDS,
  signRedirectBatch,
  verifyRedirectBatch,
} from './domain/signature';
export { mountRedirectEventsRoutes } from './http/redirect-events-routes';
export type { RedirectEventsRoutesDeps } from './http/redirect-events-routes';
export { postgresRedirectCountStore } from './infrastructure/redirect-count-store';
export type { RedirectCount, RedirectCountStore } from './infrastructure/redirect-count-store';
