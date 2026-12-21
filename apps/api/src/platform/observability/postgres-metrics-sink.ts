import type { Database } from '@1minitman/db';
import type { MetricsSink } from './metrics-flusher';
import type { IpRollupRow, RollupRow, SampleRow } from './request-metrics';

/** Rows per INSERT, well under PostgreSQL's 65,535 bind parameters (14 columns a row). */
const CHUNK = 1_000;

const chunks = <T>(rows: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
};

const rollupRecord = (row: RollupRow) => ({
  bucket_start: row.bucketStart.toISOString(),
  route_key: row.routeKey,
  method: row.method,
  status_class: row.statusClass,
  platform: row.platform,
  country: row.country,
  requests: row.requests,
  errors: row.errors,
  rate_limited: row.rateLimited,
  p50_ms: row.p50Ms,
  p95_ms: row.p95Ms,
  p99_ms: row.p99Ms,
  bytes_in: row.bytesIn,
  bytes_out: row.bytesOut,
});

const sampleRecord = (row: SampleRow) => ({
  at: row.at.toISOString(),
  request_id: row.requestId,
  route_key: row.routeKey,
  method: row.method,
  status: row.status,
  latency_ms: row.latencyMs,
  ip_prefix: row.ipPrefix,
  platform: row.platform,
  app_version: row.appVersion,
  error_code: row.errorCode,
  country: row.country,
  asn: row.asn,
  user_agent_family: row.userAgentFamily,
});

const ipRollupRecord = (row: IpRollupRow) => ({
  bucket_start: row.bucketStart.toISOString(),
  ip_prefix: row.ipPrefix,
  asn: row.asn,
  country: row.country,
  route_key: row.routeKey,
  user_agent_family: row.userAgentFamily,
  requests: row.requests,
  errors: row.errors,
  rate_limited: row.rateLimited,
  status_4xx: row.status4xx,
  status_5xx: row.status5xx,
  p50_ms: row.p50Ms,
  p95_ms: row.p95Ms,
  p99_ms: row.p99Ms,
  bytes_out: row.bytesOut,
});

// Timestamps go as ISO text: the columns are timestamptz, so PostgreSQL parses them.

/**
 * Writes rollups and samples in one transaction, so a retry after a failure never counts a minute
 * twice. A bucket that already has a row (another API instance, the same minute) is merged:
 * counts add up, p50 is weighted by requests, p95 and p99 keep the larger value (GAP-MOD00-39,
 * `mergeRollup()`). Neither table has row-level security, so the member pool (`app_api`) writes
 * them [SQL].
 */
export const postgresMetricsSink = (database: Database): MetricsSink => ({
  async write({ rollups, ipRollups, samples }) {
    if (rollups.length === 0 && ipRollups.length === 0 && samples.length === 0) return;
    await database.sql.begin(async (tx) => {
      for (const part of chunks(rollups.map(rollupRecord))) {
        await tx`
          INSERT INTO api_request_rollups ${tx(part)}
          ON CONFLICT (bucket_start, route_key, method, status_class, platform, country)
          DO UPDATE SET
            p50_ms = CASE
              WHEN api_request_rollups.p50_ms IS NULL OR excluded.p50_ms IS NULL
                THEN COALESCE(api_request_rollups.p50_ms, excluded.p50_ms)
              ELSE round(
                (api_request_rollups.p50_ms::numeric * api_request_rollups.requests
                  + excluded.p50_ms::numeric * excluded.requests)
                / GREATEST(1, api_request_rollups.requests + excluded.requests))::integer
            END,
            p95_ms = GREATEST(api_request_rollups.p95_ms, excluded.p95_ms),
            p99_ms = GREATEST(api_request_rollups.p99_ms, excluded.p99_ms),
            requests = api_request_rollups.requests + excluded.requests,
            errors = api_request_rollups.errors + excluded.errors,
            rate_limited = api_request_rollups.rate_limited + excluded.rate_limited,
            bytes_in = api_request_rollups.bytes_in + excluded.bytes_in,
            bytes_out = api_request_rollups.bytes_out + excluded.bytes_out`;
      }
      // P-0772 (MOD-17-API-01): the per-prefix rows, merged as the rollups are.
      for (const part of chunks(ipRollups.map(ipRollupRecord))) {
        await tx`
          INSERT INTO api_request_ip_rollups ${tx(part)}
          ON CONFLICT (bucket_start, ip_prefix, asn, country, route_key, user_agent_family)
          DO UPDATE SET
            p50_ms = CASE
              WHEN api_request_ip_rollups.p50_ms IS NULL OR excluded.p50_ms IS NULL
                THEN COALESCE(api_request_ip_rollups.p50_ms, excluded.p50_ms)
              ELSE round(
                (api_request_ip_rollups.p50_ms::numeric * api_request_ip_rollups.requests
                  + excluded.p50_ms::numeric * excluded.requests)
                / GREATEST(1, api_request_ip_rollups.requests + excluded.requests))::integer
            END,
            p95_ms = GREATEST(api_request_ip_rollups.p95_ms, excluded.p95_ms),
            p99_ms = GREATEST(api_request_ip_rollups.p99_ms, excluded.p99_ms),
            requests = api_request_ip_rollups.requests + excluded.requests,
            errors = api_request_ip_rollups.errors + excluded.errors,
            rate_limited = api_request_ip_rollups.rate_limited + excluded.rate_limited,
            status_4xx = api_request_ip_rollups.status_4xx + excluded.status_4xx,
            status_5xx = api_request_ip_rollups.status_5xx + excluded.status_5xx,
            bytes_out = api_request_ip_rollups.bytes_out + excluded.bytes_out`;
      }
      for (const part of chunks(samples.map(sampleRecord))) {
        await tx`INSERT INTO api_request_samples ${tx(part)}`;
      }
    });
  },
});
