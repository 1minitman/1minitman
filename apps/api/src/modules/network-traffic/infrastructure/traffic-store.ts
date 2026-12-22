import type { Database } from '@1minitman/db';
import {
  NETWORK_TOP_N,
  type AdminNetworkRollupQuery,
  type AdminNetworkRollups,
  type AdminNetworkSampleQuery,
  type AdminNetworkSamplePage,
  type AdminNetworkTop,
  type AdminNetworkTopQuery,
} from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { createCursorCodec } from '../../../platform/pagination';
import { MAX_RANGE_DAYS_KEY, type Bucket } from '../domain/traffic';

// The network reads on the admin pool (MOD-17-API-03a, P-0844; TRX-618; plan §3.2, §4.1, rule 10).
// Counts are summed as text so a bigint reaches the response whole; latency merges as the metrics
// flusher merges a bucket (postgres-metrics-sink): p50 the requests-weighted mean, p95 and p99 the
// highest. Buckets are cut in UTC.

export interface TrafficStore {
  /** `network.max_range_days`, or null when the setting is missing or not a whole number. */
  maxRangeDays(): Promise<number | null>;
  rollups(query: AdminNetworkRollupQuery, bucket: Bucket): Promise<AdminNetworkRollups>;
  samples(query: AdminNetworkSampleQuery): Promise<AdminNetworkSamplePage>;
  top(query: AdminNetworkTopQuery): Promise<AdminNetworkTop>;
}

const num = (value: unknown): number => Number(value ?? 0);
const intOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const iso = (value: unknown): string => new Date(value as string).toISOString();

const GROUP_COLUMN: Record<AdminNetworkRollupQuery['group_by'], SQL> = {
  none: sql`NULL::text`,
  route: sql`r.route_key`,
  country: sql`r.country`,
  platform: sql`r.platform`,
  status_class: sql`r.status_class::text`,
};

/** The route filters both the rollups and the samples take. */
const routeFilters = (
  q: Pick<AdminNetworkRollupQuery, 'route_key' | 'platform' | 'country' | 'status_class'>,
  status: SQL,
): SQL => sql`
  ${q.route_key ? sql`AND r.route_key = ${q.route_key}` : sql``}
  ${q.platform ? sql`AND r.platform = ${q.platform}` : sql``}
  ${q.country ? sql`AND r.country = ${q.country}` : sql``}
  ${q.status_class === undefined ? sql`` : sql`AND ${status} = ${q.status_class}`}`;

const MERGED = sql`
  sum(r.requests)::text AS requests,
  sum(r.errors)::text AS errors,
  sum(r.rate_limited)::text AS rate_limited,
  round(sum(r.p50_ms::numeric * r.requests) FILTER (WHERE r.p50_ms IS NOT NULL)
        / NULLIF(sum(r.requests) FILTER (WHERE r.p50_ms IS NOT NULL), 0))::int AS p50_ms,
  max(r.p95_ms) AS p95_ms,
  max(r.p99_ms) AS p99_ms`;

type Figures = {
  grp: string | null;
  requests: string;
  errors: string;
  rate_limited: string;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
};
const figures = (row: Figures) => ({
  group: row.grp,
  requests: num(row.requests),
  errors: num(row.errors),
  rate_limited: num(row.rate_limited),
  p50_ms: intOrNull(row.p50_ms),
  p95_ms: intOrNull(row.p95_ms),
  p99_ms: intOrNull(row.p99_ms),
});

const sampleCodec = createCursorCodec({
  list: 'admin.network.samples',
  sort: 'at:desc',
  kind: 'timestamp',
  idKind: 'bigint',
});

const TOP_COLUMN: Record<AdminNetworkTopQuery['dimension'], SQL> = {
  ip_prefix: sql`r.ip_prefix`,
  asn: sql`r.asn`,
  country: sql`r.country`,
  route: sql`r.route_key`,
  user_agent: sql`r.user_agent_family`,
};

/** The `risk_ips` rows a top row's key covers: addresses inside a prefix, or with an ASN. */
const RISK_MATCH: Partial<Record<AdminNetworkTopQuery['dimension'], SQL>> = {
  ip_prefix: sql`i.ip <<= t.k`,
  asn: sql`i.asn = t.k`,
};

export const createTrafficStore = (database: Database): TrafficStore => {
  const rows = async <R>(query: SQL): Promise<R[]> =>
    [...((await database.db.execute(query)) as unknown as R[])].map((row) => ({ ...row }));

  return {
    async maxRangeDays() {
      const [row] = await rows<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${MAX_RANGE_DAYS_KEY}`,
      );
      return Number.isInteger(row?.value) && (row!.value as number) > 0
        ? (row!.value as number)
        : null;
    },

    async rollups(q, bucket) {
      const range = sql`r.bucket_start >= ${q.from}::timestamptz AND r.bucket_start < ${q.to}::timestamptz`;
      const filters = routeFilters(q, sql`r.status_class`);
      const group = GROUP_COLUMN[q.group_by];
      const series = await rows<Figures & { bucket_start: string }>(sql`
        SELECT date_trunc(${bucket}, r.bucket_start, 'UTC') AS bucket_start, ${group} AS grp, ${MERGED}
          FROM api_request_rollups r
         WHERE ${range} ${filters}
         GROUP BY 1, 2
         ORDER BY 1, 2`);
      const totals = await rows<Figures>(sql`
        SELECT ${group} AS grp, ${MERGED}
          FROM api_request_rollups r
         WHERE ${range} ${filters}
         GROUP BY 1
         ORDER BY sum(r.requests) DESC, 1`);
      return {
        from: iso(q.from),
        to: iso(q.to),
        bucket,
        group_by: q.group_by,
        series: series.map((row) => ({ bucket_start: iso(row.bucket_start), ...figures(row) })),
        totals: totals.map(figures),
      };
    },

    async samples(q) {
      let prefix: string | null = null;
      if (q.ip_prefix !== undefined) {
        try {
          const [row] = await rows<{ prefix: string | null }>(sql`
            SELECT CASE WHEN (family(${q.ip_prefix}::cidr) = 4 AND masklen(${q.ip_prefix}::cidr) = 24)
                          OR (family(${q.ip_prefix}::cidr) = 6 AND masklen(${q.ip_prefix}::cidr) = 48)
                        THEN ${q.ip_prefix}::cidr::text END AS prefix`);
          prefix = row?.prefix ?? null;
        } catch {
          prefix = null;
        }
        if (!prefix) {
          throw new ProblemError('validation', {
            errors: [
              {
                path: 'ip_prefix',
                code: 'invalid_format',
                message: 'A /24 (IPv4) or /48 (IPv6) network with no host bits set',
              },
            ],
          });
        }
      }
      const after = sampleCodec.decode(q.cursor);
      // The key is whole microseconds since the epoch, as the incidents list carries a timestamp.
      const afterKey = after
        ? sql`(timestamptz 'epoch' + (${after.key}::bigint / 1000000) * interval '1 second'
                + (${after.key}::bigint % 1000000) * interval '1 microsecond')`
        : null;
      const found = await rows<{
        id: string;
        cursor_key: string;
        at: string;
        method: string;
        route_key: string;
        status: number;
        latency_ms: number;
        platform: string | null;
        app_version: string | null;
        ip_prefix: string | null;
        error_code: string | null;
        country: string | null;
        asn: number | null;
        user_agent_family: string | null;
      }>(sql`
        SELECT r.id::text AS id, ((extract(epoch from r.at) * 1000000)::bigint)::text AS cursor_key,
               r.at, r.method, r.route_key, r.status, r.latency_ms, r.platform, r.app_version,
               r.ip_prefix::text AS ip_prefix, r.error_code, r.country, r.asn, r.user_agent_family
          FROM api_request_samples r
         WHERE r.at >= ${q.from}::timestamptz AND r.at < ${q.to}::timestamptz
           ${routeFilters(q, sql`(r.status / 100)`)}
           ${prefix ? sql`AND r.ip_prefix = ${prefix}::cidr` : sql``}
           ${afterKey ? sql`AND (r.at, r.id) < (${afterKey}, ${after!.id}::bigint)` : sql``}
         ORDER BY r.at DESC, r.id DESC
         LIMIT ${q.limit + 1}`);
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      const more = found.length > q.limit;
      return {
        items: page.map((row) => ({
          at: iso(row.at),
          method: row.method,
          route_key: row.route_key,
          status: Number(row.status),
          latency_ms: Number(row.latency_ms),
          platform: row.platform,
          app_version: row.app_version,
          ip_prefix: row.ip_prefix,
          error_code: row.error_code,
          country: row.country,
          asn: intOrNull(row.asn),
          user_agent_family: row.user_agent_family,
        })),
        next_cursor:
          more && last
            ? sampleCodec.encode({ key: last.cursor_key, id: last.id, toward: 'next' })
            : null,
        prev_cursor: null,
        has_more: more,
      };
    },

    async top(q) {
      const match = RISK_MATCH[q.dimension];
      const found = await rows<{
        k: string;
        requests: string;
        errors: string;
        rate_limited: string;
        status_4xx: string;
        status_5xx: string;
        bytes_out: string;
        risky_ips: string | null;
        max_risk_score: string | null;
        any_vpn: boolean | null;
        any_hosting: boolean | null;
      }>(sql`
        WITH t AS (
          SELECT ${TOP_COLUMN[q.dimension]} AS k,
                 sum(r.requests) AS requests, sum(r.errors) AS errors,
                 sum(r.rate_limited) AS rate_limited, sum(r.status_4xx) AS status_4xx,
                 sum(r.status_5xx) AS status_5xx, sum(r.bytes_out) AS bytes_out
            FROM api_request_ip_rollups r
           WHERE r.bucket_start >= ${q.from}::timestamptz AND r.bucket_start < ${q.to}::timestamptz
           GROUP BY 1
           ORDER BY sum(r.requests) DESC, 1
           LIMIT ${NETWORK_TOP_N})
        SELECT t.k::text AS k, t.requests::text AS requests, t.errors::text AS errors,
               t.rate_limited::text AS rate_limited, t.status_4xx::text AS status_4xx,
               t.status_5xx::text AS status_5xx, t.bytes_out::text AS bytes_out,
               ${
                 match
                   ? sql`risk.risky_ips::text AS risky_ips, risk.max_risk_score::text AS max_risk_score,
                         risk.any_vpn, risk.any_hosting`
                   : sql`NULL AS risky_ips, NULL AS max_risk_score, NULL AS any_vpn, NULL AS any_hosting`
               }
          FROM t
          ${
            match
              ? sql`CROSS JOIN LATERAL (
                  SELECT count(*) AS risky_ips, max(i.risk_score) AS max_risk_score,
                         coalesce(bool_or(i.is_vpn), false) AS any_vpn,
                         coalesce(bool_or(i.is_hosting), false) AS any_hosting
                    FROM risk_ips i WHERE ${match}) risk`
              : sql``
          }
         ORDER BY t.requests DESC, t.k`);
      return {
        from: iso(q.from),
        to: iso(q.to),
        dimension: q.dimension,
        items: found.map((row) => ({
          key: row.k,
          requests: num(row.requests),
          errors: num(row.errors),
          rate_limited: num(row.rate_limited),
          status_4xx: num(row.status_4xx),
          status_5xx: num(row.status_5xx),
          bytes_out: num(row.bytes_out),
          risk: match
            ? {
                risky_ips: num(row.risky_ips),
                max_risk_score: row.max_risk_score === null ? null : Number(row.max_risk_score),
                any_vpn: row.any_vpn === true,
                any_hosting: row.any_hosting === true,
              }
            : null,
        })),
      };
    },
  };
};
