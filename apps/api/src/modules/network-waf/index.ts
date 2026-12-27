// MOD-17-API-06 (P-1120, TRX-894): the WAF page, behind a read-only Cloudflare port.
export {
  WafUnavailableError,
  type StoredWafStatus,
  type WafReader,
  type WafSnapshot,
  type WafStatusCache,
  type WafStore,
} from './application/ports';
export {
  createWafReads,
  WAF_FRESH_MS,
  WAF_READ_TIMEOUT_MS,
  type WafReads,
  type WafReadsDeps,
} from './application/waf-reads';
export { mountWafRoutes, type WafRoutesDeps } from './http/waf-routes';
export {
  PLACEHOLDER_WAF_SNAPSHOT,
  placeholderWafReader,
  wafReaderFromProcess,
} from './infrastructure/placeholder-waf';
export { redisWafStatusCache, WAF_STATUS_KEY } from './infrastructure/waf-status-cache';
export { createWafStore, WAF_DRIFT_ENTRIES } from './infrastructure/waf-store';
