/**
 * The API's probe routes (packages/contracts/src/routes/system.ts: `healthRoute`,
 * `readinessRoute`, `workerHealthRoute`), as `api_request_rollups.route_key` holds them. They are
 * rolled up like any route, and `/ready` and `/health/worker` answer 503 by design, so the SLO and
 * the 5xx spike (P-1089) leave them out. `slo-evaluate.test.ts` checks this list against the
 * contracts.
 */
export const PROBE_ROUTES: readonly string[] = ['/health', '/ready', '/health/worker'];

/**
 * P-1099 (TRX-873): the discovery deck as `api_request_rollups.route_key` holds it, the member base
 * path and `discoveryDeckRoute.path` (packages/contracts/src/routes/discovery.ts). Its p95 budget
 * is its own ([TR] §15.1); `slo-evaluate.test.ts` checks it against the contracts.
 */
export const DECK_ROUTE_KEY = '/v1/discovery/deck';
