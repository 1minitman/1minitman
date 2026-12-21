import type { Logger } from '../logger';
import {
  minuteStart,
  type IpRollupRow,
  type MetricsBatch,
  type RequestMetrics,
  type RollupRow,
  type SampleRow,
} from './request-metrics';

/** Where finished minutes go: `postgresMetricsSink()` in the API, a fake in tests. */
export interface MetricsSink {
  /** Writes the batch atomically: either every row lands or none does. */
  write(batch: MetricsBatch): Promise<void>;
}

/** Time and timers, injected so tests can drive the minute boundary. */
export interface FlusherClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: FlusherClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    // A pending flush never keeps the process alive on its own.
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const MINUTE_MS = 60_000;

/**
 * The flush runs this long after each minute boundary, so a timer that fires a little early still
 * finds the previous minute complete.
 */
export const FLUSH_DELAY_MS = 1_000;

/**
 * While the database refuses writes, finished minutes wait in memory and are retried on the next
 * tick. Beyond these caps the oldest are dropped (and logged) rather than letting memory grow
 * without bound. No source gives the numbers: **Recommendation** in GAP-MOD00-39.
 */
export const MAX_PENDING_ROLLUPS = 50_000;
export const MAX_PENDING_SAMPLES = 20_000;
/** P-0772: the per-prefix rows waiting, capped as the rollups are (coordinator, 21 Dec 2026). */
export const MAX_PENDING_IP_ROLLUPS = 50_000;

/** How long `stop()` waits for a write already running. */
export const STOP_WAIT_MS = 5_000;

const rollupKey = (row: RollupRow) =>
  [
    row.bucketStart.getTime(),
    row.routeKey,
    row.method,
    row.statusClass,
    row.platform,
    row.country,
  ].join('\u0000');

/**
 * Two rows of one bucket (a retry that meets a later drain, or another API instance, through the
 * upsert) combine as counts summed, p50 weighted by requests and p95/p99 as the larger value. The
 * table stores no histogram, so exact percentiles across instances are impossible
 * (GAP-MOD00-39). `postgresMetricsSink()` applies the same rule in SQL.
 */
export const mergeRollup = (a: RollupRow, b: RollupRow): RollupRow => {
  const requests = a.requests + b.requests;
  const weighted =
    a.p50Ms === null || b.p50Ms === null
      ? (a.p50Ms ?? b.p50Ms)
      : Math.round((a.p50Ms * a.requests + b.p50Ms * b.requests) / Math.max(1, requests));
  const larger = (x: number | null, y: number | null) =>
    x === null ? y : y === null ? x : Math.max(x, y);
  return {
    ...a,
    requests,
    errors: a.errors + b.errors,
    rateLimited: a.rateLimited + b.rateLimited,
    bytesIn: a.bytesIn + b.bytesIn,
    bytesOut: a.bytesOut + b.bytesOut,
    p50Ms: weighted,
    p95Ms: larger(a.p95Ms, b.p95Ms),
    p99Ms: larger(a.p99Ms, b.p99Ms),
  };
};

const ipRollupKey = (row: IpRollupRow) =>
  [
    row.bucketStart.getTime(),
    row.ipPrefix,
    row.asn,
    row.country,
    row.routeKey,
    row.userAgentFamily,
  ].join('\u0000');

/** `mergeRollup()`'s rule for a per-prefix row (P-0772); the sink applies it in SQL too. */
export const mergeIpRollup = (a: IpRollupRow, b: IpRollupRow): IpRollupRow => {
  const requests = a.requests + b.requests;
  const weighted =
    a.p50Ms === null || b.p50Ms === null
      ? (a.p50Ms ?? b.p50Ms)
      : Math.round((a.p50Ms * a.requests + b.p50Ms * b.requests) / Math.max(1, requests));
  const larger = (x: number | null, y: number | null) =>
    x === null ? y : y === null ? x : Math.max(x, y);
  return {
    ...a,
    requests,
    errors: a.errors + b.errors,
    rateLimited: a.rateLimited + b.rateLimited,
    status4xx: a.status4xx + b.status4xx,
    status5xx: a.status5xx + b.status5xx,
    bytesOut: a.bytesOut + b.bytesOut,
    p50Ms: weighted,
    p95Ms: larger(a.p95Ms, b.p95Ms),
    p99Ms: larger(a.p99Ms, b.p99Ms),
  };
};

export interface MetricsFlusher {
  /**
   * Drains the finished minutes and writes them with whatever is still pending, after any write
   * already running.
   */
  flushNow(): Promise<void>;
  /** Stops the timer and writes everything, the current minute included. */
  stop(): Promise<void>;
  /** Rows waiting for a successful write (tests and the readiness of later alerts). */
  pending(): { rollups: number; ipRollups: number; samples: number };
}

export interface MetricsFlusherOptions {
  metrics: RequestMetrics;
  sink: MetricsSink;
  logger: Logger;
  clock?: FlusherClock;
}

/**
 * The API metrics flusher (MOD-00 plan section 4.1 behaviour 15, [TR §14]): once a minute, the
 * finished minute buckets go to `api_request_rollups` and the samples to `api_request_samples`.
 * It runs off the request path; a failed write is logged and retried on the next tick, and a write
 * that is still running when the next tick comes is not doubled.
 */
export const startMetricsFlusher = ({
  metrics,
  sink,
  logger,
  clock = systemClock,
}: MetricsFlusherOptions): MetricsFlusher => {
  const pendingRollups = new Map<string, RollupRow>();
  const pendingIpRollups = new Map<string, IpRollupRow>();
  let pendingSamples: SampleRow[] = [];
  let inFlight: Promise<void> | undefined;
  let timer: unknown;
  let stopped = false;

  const absorb = (batch: MetricsBatch) => {
    for (const row of batch.rollups) {
      const key = rollupKey(row);
      const existing = pendingRollups.get(key);
      pendingRollups.set(key, existing ? mergeRollup(existing, row) : row);
    }
    for (const row of batch.ipRollups) {
      const key = ipRollupKey(row);
      const existing = pendingIpRollups.get(key);
      pendingIpRollups.set(key, existing ? mergeIpRollup(existing, row) : row);
    }
    pendingSamples.push(...batch.samples);

    let droppedRollups = 0;
    // Map iteration order is insertion order, so the first keys are the oldest minutes.
    for (const key of pendingRollups.keys()) {
      if (pendingRollups.size <= MAX_PENDING_ROLLUPS) break;
      pendingRollups.delete(key);
      droppedRollups += 1;
    }
    let droppedIpRollups = 0;
    for (const key of pendingIpRollups.keys()) {
      if (pendingIpRollups.size <= MAX_PENDING_IP_ROLLUPS) break;
      pendingIpRollups.delete(key);
      droppedIpRollups += 1;
    }
    const droppedSamples = Math.max(0, pendingSamples.length - MAX_PENDING_SAMPLES);
    if (droppedSamples > 0) pendingSamples = pendingSamples.slice(droppedSamples);
    if (droppedRollups > 0 || droppedIpRollups > 0 || droppedSamples > 0) {
      logger.warn('metrics flush backlog full: oldest rows dropped', {
        dropped_rollup_count: droppedRollups,
        dropped_ip_rollup_count: droppedIpRollups,
        dropped_sample_count: droppedSamples,
      });
    }
  };

  const write = async () => {
    if (pendingRollups.size === 0 && pendingIpRollups.size === 0 && pendingSamples.length === 0) {
      return;
    }
    const rollups = [...pendingRollups.values()];
    const ipRollups = [...pendingIpRollups.values()];
    const samples = pendingSamples;
    pendingRollups.clear();
    pendingIpRollups.clear();
    pendingSamples = [];
    try {
      await sink.write({ rollups, ipRollups, samples });
    } catch (error) {
      // Put them back for the next tick; anything recorded meanwhile merges in.
      absorb({ rollups, ipRollups, samples });
      logger.warn('metrics flush failed; will retry next minute', {
        error: error instanceof Error ? error.message : String(error),
        rollup_count: rollups.length,
        ip_rollup_count: ipRollups.length,
        sample_count: samples.length,
      });
    }
  };

  const flush = async (before: number) => {
    absorb(metrics.drain(before));
    // A slow write is not doubled: what was just drained waits for the next tick.
    if (inFlight) return;
    inFlight = write().finally(() => {
      inFlight = undefined;
    });
    await inFlight;
  };

  const schedule = () => {
    if (stopped) return;
    const now = clock.now();
    const delay = minuteStart(now) + MINUTE_MS + FLUSH_DELAY_MS - now;
    timer = clock.setTimeout(() => {
      // The next tick is set before this one writes, so a write that hangs stops nothing.
      schedule();
      void flush(minuteStart(clock.now())).catch(() => undefined);
    }, delay);
  };
  schedule();

  return {
    async flushNow() {
      if (inFlight) await inFlight;
      await flush(minuteStart(clock.now()));
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      if (inFlight) {
        // A write that hangs must not hold the shutdown: wait a bounded time, then give up.
        let waited: unknown;
        const timeout = new Promise<boolean>((resolve) => {
          waited = clock.setTimeout(() => resolve(false), STOP_WAIT_MS);
        });
        const finished = await Promise.race([inFlight.then(() => true), timeout]);
        clock.clearTimeout(waited);
        if (!finished) {
          logger.warn('metrics flush still running at shutdown; last minute not written', {
            rollup_count: pendingRollups.size,
          });
          return;
        }
      }
      await flush(Number.POSITIVE_INFINITY);
    },
    pending: () => ({
      rollups: pendingRollups.size,
      ipRollups: pendingIpRollups.size,
      samples: pendingSamples.length,
    }),
  };
};
