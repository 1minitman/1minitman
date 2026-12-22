import type { AdminNetworkStreamQuery, NetworkLiveSample } from '@1minitman/contracts';
import type { SampleRow } from '../../../platform/observability/request-metrics';

// What the A32 Live view may show of a sampled request (MOD-17-API-03b, P-0845; TRX-619; plan
// §3.2 "time, method, route key, status, latency, platform, app version, IP prefix, error code",
// the country for its filter; rule 10). Only this crosses Redis: never the request id, the ASN,
// the user agent or an address.

export const toLiveSample = (row: SampleRow): NetworkLiveSample => ({
  sampled: true,
  at: row.at.toISOString(),
  method: row.method,
  route_key: row.routeKey,
  status: row.status,
  latency_ms: row.latencyMs,
  platform: row.platform,
  app_version: row.appVersion,
  ip_prefix: row.ipPrefix,
  error_code: row.errorCode,
  country: row.country,
});

/** Whether a sample passes one stream's Live filters. */
export const matchesLiveFilters = (
  sample: NetworkLiveSample,
  filters: AdminNetworkStreamQuery,
): boolean =>
  (filters.route_key === undefined || sample.route_key === filters.route_key) &&
  (filters.status_class === undefined ||
    Math.floor(sample.status / 100) === filters.status_class) &&
  (filters.platform === undefined || sample.platform === filters.platform) &&
  (filters.country === undefined || sample.country === filters.country);
