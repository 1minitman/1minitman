/**
 * The API's probe routes (packages/contracts/src/routes/system.ts: `healthRoute`,
 * `readinessRoute`, `workerHealthRoute`), as `api_request_rollups.route_key` holds them. They are
 * rolled up like any route, and `/ready` and `/health/worker` answer 503 by design, so the SLO and
 * the 5xx spike (P-1089) leave them out. `slo-evaluate.test.ts` checks this list against the
 * contracts.
 */
export const PROBE_ROUTES: readonly string[] = ['/health', '/ready', '/health/worker'];
