/**
 * Per-request timings aggregated in memory, one bucket per minute (MOD-00 plan section 4.1
 * behaviour 15, [TR §14], [SQL] `api_request_rollups` and `api_request_samples`). `record()` is
 * synchronous and does no I/O, so it never holds up a response; the flusher drains the finished
 * minutes and writes them (`metrics-flusher.ts`).
 */

/** The `method` CHECK of `api_request_rollups` [SQL]. `WS` is the WebSocket upgrade. */
export const ROLLUP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS'] as const;
export type RollupMethod = (typeof ROLLUP_METHODS)[number];

/** The column defaults of `api_request_rollups` [SQL] (`ZZ` = unknown country). */
export const UNKNOWN_PLATFORM = 'unknown';
export const UNKNOWN_COUNTRY = 'ZZ';

/**
 * `asn` when it is unknown: the column default. No source gives the ASN at the origin yet
 * (TRX-089, GAP-MOD17-04: a Cloudflare-forwarded header or a local database, 0 when unknown).
 */
export const UNKNOWN_ASN = 0;

/**
 * Samples: every 5xx and 1% of the rest, as the `api_request_samples` table comment states
 * [SQL]. The rate is a schema fact, not a tunable.
 */
export const SAMPLE_RATE_NON_ERROR = 0.01;

const MINUTE_MS = 60_000;

/** One finished request, as the observe middleware measures it. Ids and classes only. */
export interface RequestObservation {
  /** When the response was ready (ms since the epoch); decides the minute bucket. */
  at: number;
  requestId: string;
  /** The matched route pattern (`/v1/things/:id`), never the concrete path. */
  routeKey: string;
  method: RollupMethod;
  status: number;
  latencyMs: number;
  platform: string;
  country: string;
  bytesIn: number;
  bytesOut: number;
  /** Already truncated to /24 or /48 (`ipPrefix()`), or null. */
  ipPrefix: string | null;
  appVersion: string | null;
  /** The registry code of a problem response (`reason`), or null. */
  errorCode: string | null;
  /** The client stack (`userAgentFamily()`); `unknown` without a header (P-0772). */
  userAgentFamily: string;
}

/** A row of `api_request_rollups` [SQL]. */
export interface RollupRow {
  bucketStart: Date;
  routeKey: string;
  method: RollupMethod;
  statusClass: 1 | 2 | 3 | 4 | 5;
  platform: string;
  country: string;
  requests: number;
  errors: number;
  rateLimited: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  bytesIn: number;
  bytesOut: number;
}

/**
 * A row of `api_request_ip_rollups` [SQL] (MOD-17-API-01, P-0772): one minute, one /24 or /48
 * prefix, its ASN, country, route and user-agent family. Prefixes only (rule 10).
 */
export interface IpRollupRow {
  bucketStart: Date;
  ipPrefix: string;
  asn: number;
  country: string;
  routeKey: string;
  userAgentFamily: string;
  requests: number;
  errors: number;
  rateLimited: number;
  status4xx: number;
  status5xx: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  bytesOut: number;
}

/** A row of `api_request_samples` [SQL]; `user_hash` stays null (GAP-MOD00-39). */
export interface SampleRow {
  at: Date;
  requestId: string;
  routeKey: string;
  method: RollupMethod;
  status: number;
  latencyMs: number;
  ipPrefix: string | null;
  platform: string | null;
  appVersion: string | null;
  errorCode: string | null;
  country: string | null;
  /** P-0772: `UNKNOWN_ASN` until a source exists (GAP-MOD17-04). */
  asn: number;
  userAgentFamily: string;
}

/** What one drain hands to the sink. */
export interface MetricsBatch {
  rollups: RollupRow[];
  /** P-0772: per prefix; empty for requests with no client address. */
  ipRollups: IpRollupRow[];
  samples: SampleRow[];
}

interface IpBucket {
  row: Omit<IpRollupRow, 'p50Ms' | 'p95Ms' | 'p99Ms'>;
  latencies: number[];
}

interface Bucket {
  row: Omit<RollupRow, 'p50Ms' | 'p95Ms' | 'p99Ms'>;
  latencies: number[];
}

export interface RequestMetrics {
  /** Adds one request; never throws and does no I/O. */
  record(observation: RequestObservation): void;
  /**
   * Removes and returns every bucket that started before `beforeMs` (a minute boundary), with
   * the samples taken so far. Pass `Infinity` at shutdown to take the current minute too.
   */
  drain(beforeMs: number): MetricsBatch;
}

export interface RequestMetricsOptions {
  /** Uniform in [0, 1); replaced in tests. */
  random?: () => number;
  /**
   * Each sample as it is taken (MOD-17-API-03b, P-0845: the Live view). Called synchronously and
   * guarded: whatever it throws is dropped, so it can never fail a request.
   */
  onSample?: (sample: SampleRow) => void;
}

export const minuteStart = (ms: number): number => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/** Nearest-rank percentile of sorted values. */
const percentile = (sorted: readonly number[], p: number): number | null => {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
};

const statusClass = (status: number): RollupRow['statusClass'] => {
  const value = Math.floor(status / 100);
  return (value >= 1 && value <= 5 ? value : 5) as RollupRow['statusClass'];
};

/**
 * `errors` counts 5xx answers and `rate_limited` 429s within each bucket. The schema names both
 * columns but defines neither: **Recommendation** in GAP-MOD00-39.
 */
const isError = (status: number) => status >= 500;
const isRateLimited = (status: number) => status === 429;

export const createRequestMetrics = (options: RequestMetricsOptions = {}): RequestMetrics => {
  const random = options.random ?? Math.random;
  const buckets = new Map<string, Bucket>();
  const ipBuckets = new Map<string, IpBucket>();
  let samples: SampleRow[] = [];

  const record = (o: RequestObservation) => {
    try {
      const bucketStart = minuteStart(o.at);
      const cls = statusClass(o.status);
      const key = [bucketStart, o.routeKey, o.method, cls, o.platform, o.country].join('\u0000');
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          row: {
            bucketStart: new Date(bucketStart),
            routeKey: o.routeKey,
            method: o.method,
            statusClass: cls,
            platform: o.platform,
            country: o.country,
            requests: 0,
            errors: 0,
            rateLimited: 0,
            bytesIn: 0,
            bytesOut: 0,
          },
          latencies: [],
        };
        buckets.set(key, bucket);
      }
      const latency = Math.max(0, Math.round(o.latencyMs));
      bucket.row.requests += 1;
      if (isError(o.status)) bucket.row.errors += 1;
      if (isRateLimited(o.status)) bucket.row.rateLimited += 1;
      bucket.row.bytesIn += Math.max(0, o.bytesIn);
      bucket.row.bytesOut += Math.max(0, o.bytesOut);
      bucket.latencies.push(latency);

      // P-0772: the same request per prefix, when the client address is known.
      if (o.ipPrefix !== null) {
        const ipKey = [
          bucketStart,
          o.ipPrefix,
          UNKNOWN_ASN,
          o.country,
          o.routeKey,
          o.userAgentFamily,
        ].join('\u0000');
        let ip = ipBuckets.get(ipKey);
        if (!ip) {
          ip = {
            row: {
              bucketStart: new Date(bucketStart),
              ipPrefix: o.ipPrefix,
              asn: UNKNOWN_ASN,
              country: o.country,
              routeKey: o.routeKey,
              userAgentFamily: o.userAgentFamily,
              requests: 0,
              errors: 0,
              rateLimited: 0,
              status4xx: 0,
              status5xx: 0,
              bytesOut: 0,
            },
            latencies: [],
          };
          ipBuckets.set(ipKey, ip);
        }
        ip.row.requests += 1;
        if (isError(o.status)) ip.row.errors += 1;
        if (isRateLimited(o.status)) ip.row.rateLimited += 1;
        if (cls === 4) ip.row.status4xx += 1;
        if (cls === 5) ip.row.status5xx += 1;
        ip.row.bytesOut += Math.max(0, o.bytesOut);
        ip.latencies.push(latency);
      }

      if (o.status >= 500 || random() < SAMPLE_RATE_NON_ERROR) {
        const sample: SampleRow = {
          at: new Date(o.at),
          requestId: o.requestId,
          routeKey: o.routeKey,
          method: o.method,
          status: o.status,
          latencyMs: latency,
          ipPrefix: o.ipPrefix,
          platform: o.platform === UNKNOWN_PLATFORM ? null : o.platform,
          appVersion: o.appVersion,
          errorCode: o.errorCode,
          country: o.country,
          asn: UNKNOWN_ASN,
          userAgentFamily: o.userAgentFamily,
        };
        samples.push(sample);
        try {
          options.onSample?.(sample);
        } catch {
          // The Live view never fails a request.
        }
      }
    } catch {
      // Metrics never fail a request.
    }
  };

  const drain = (beforeMs: number): MetricsBatch => {
    const rollups: RollupRow[] = [];
    for (const [key, bucket] of buckets) {
      if (bucket.row.bucketStart.getTime() >= beforeMs) continue;
      buckets.delete(key);
      const sorted = bucket.latencies.sort((a, b) => a - b);
      rollups.push({
        ...bucket.row,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
      });
    }
    const ipRollups: IpRollupRow[] = [];
    for (const [key, ip] of ipBuckets) {
      if (ip.row.bucketStart.getTime() >= beforeMs) continue;
      ipBuckets.delete(key);
      const sorted = ip.latencies.sort((a, b) => a - b);
      ipRollups.push({
        ...ip.row,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
      });
    }
    const taken = samples;
    samples = [];
    return { rollups, ipRollups, samples: taken };
  };

  return { record, drain };
};

/** Records nothing: for an app built without the flusher (tests). */
export const noopRequestMetrics: RequestMetrics = {
  record: () => undefined,
  drain: () => ({ rollups: [], ipRollups: [], samples: [] }),
};
