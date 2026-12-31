import { describe, expect, test } from 'bun:test';
import { createLogger, type Logger } from '../logger';
import {
  FLUSH_DELAY_MS,
  MAX_PENDING_IP_ROLLUPS,
  MAX_PENDING_ROLLUPS,
  mergeIpRollup,
  MAX_PENDING_SAMPLES,
  mergeRollup,
  STOP_WAIT_MS,
  startMetricsFlusher,
  systemClock,
  type FlusherClock,
  type MetricsSink,
} from './metrics-flusher';
import {
  createRequestMetrics,
  type MetricsBatch,
  type RequestMetrics,
  type RequestObservation,
  type RollupRow,
} from './request-metrics';

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);

/** A clock whose timers fire only when the test advances time. */
const fakeClock = (start: number) => {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: FlusherClock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      nextId += 1;
      timers.set(nextId, { at: now + ms, callback });
      return nextId;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  /** Moves time forward, firing every timer that falls due, and lets their writes settle. */
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    }
    now = until;
  };
  return { clock, advance, timers, set: (ms: number) => (now = ms) };
};

const recordingSink = () => {
  const batches: MetricsBatch[] = [];
  const sink: MetricsSink = {
    write: (batch) => {
      batches.push(batch);
      return Promise.resolve();
    },
  };
  return { sink, batches };
};

const quietLogger = () => {
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const base = createLogger('error');
  const logger: Logger = {
    ...base,
    warn: (message, fields) => warnings.push({ message, fields }),
    child: () => logger,
  };
  return { logger, warnings };
};

const observation = (
  at: number,
  overrides: Partial<RequestObservation> = {},
): RequestObservation => ({
  at,
  requestId: crypto.randomUUID(),
  routeKey: '/health',
  method: 'GET',
  status: 200,
  latencyMs: 5,
  platform: 'unknown',
  country: 'ZZ',
  bytesIn: 0,
  bytesOut: 10,
  ipPrefix: null,
  appVersion: null,
  errorCode: null,
  userAgentFamily: 'unknown',
  ...overrides,
});

const totalRequests = (batches: MetricsBatch[]) =>
  batches.flatMap((b) => b.rollups).reduce((sum, r) => sum + r.requests, 0);

describe('metrics flusher with an injected clock', () => {
  test('writes the finished minute just after each minute boundary', async () => {
    const time = fakeClock(T0 + 10_000);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const { sink, batches } = recordingSink();
    const flusher = startMetricsFlusher({
      metrics,
      sink,
      logger: quietLogger().logger,
      clock: time.clock,
    });

    metrics.record(observation(T0 + 10_000));
    metrics.record(observation(T0 + 50_000));
    await time.advance(50_000); // 12:01:00, before the flush delay
    expect(batches).toHaveLength(0);

    await time.advance(FLUSH_DELAY_MS); // 12:01:01
    expect(batches).toHaveLength(1);
    expect(batches[0]?.rollups.map((r) => [r.bucketStart.getTime(), r.requests])).toEqual([
      [T0, 2],
    ]);

    // Minute two: one request, flushed a minute later. A quiet minute writes nothing.
    metrics.record(observation(T0 + 70_000));
    await time.advance(60_000); // 12:02:01
    expect(batches).toHaveLength(2);
    expect(batches[1]?.rollups.map((r) => r.bucketStart.getTime())).toEqual([T0 + 60_000]);
    await time.advance(60_000); // 12:03:01
    expect(batches).toHaveLength(2);
    expect(time.timers.size).toBe(1);
    await flusher.stop();
    expect(time.timers.size).toBe(0);
  });

  test('a database error is logged, the rows are kept and retried on the next tick', async () => {
    const time = fakeClock(T0);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const { logger, warnings } = quietLogger();
    let failing = true;
    const written: MetricsBatch[] = [];
    const sink: MetricsSink = {
      write: (batch) => {
        // P-1328: a canary in the message; the log line carries the driver code only.
        if (failing) {
          return Promise.reject(
            Object.assign(new Error('connection refused canary.member@example.com +447700900123'), {
              code: 'ECONNREFUSED',
            }),
          );
        }
        written.push(batch);
        return Promise.resolve();
      },
    };
    const flusher = startMetricsFlusher({ metrics, sink, logger, clock: time.clock });

    metrics.record(observation(T0 + 1_000));
    metrics.record(observation(T0 + 2_000, { status: 503 }));
    await time.advance(60_000 + FLUSH_DELAY_MS);
    expect(written).toHaveLength(0);
    expect(flusher.pending()).toEqual({ rollups: 2, ipRollups: 0, samples: 1 });
    expect(warnings.map((w) => w.message)).toEqual([
      'metrics flush failed; will retry next minute',
    ]);
    expect(warnings[0]?.fields).toMatchObject({ error: 'ECONNREFUSED', rollup_count: 2 });
    expect(JSON.stringify(warnings)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(warnings)).not.toContain('447700900123');

    // The same bucket gets more traffic in a later minute only through another drain; a second
    // minute arrives while the database is still down, then it recovers.
    metrics.record(observation(T0 + 61_000));
    await time.advance(60_000);
    expect(flusher.pending().rollups).toBe(3);
    failing = false;
    await time.advance(60_000);
    expect(written).toHaveLength(1);
    expect(totalRequests(written)).toBe(3);
    expect(written[0]?.samples).toHaveLength(1);
    expect(flusher.pending()).toEqual({ rollups: 0, ipRollups: 0, samples: 0 });
    await flusher.stop();
  });

  test('a slow write is never doubled; what arrives meanwhile waits for the next write', async () => {
    const time = fakeClock(T0);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const writes: MetricsBatch[] = [];
    let release: () => void = () => undefined;
    const sink: MetricsSink = {
      write: (batch) => {
        writes.push(batch);
        return writes.length === 1
          ? new Promise<void>((resolve) => {
              release = resolve;
            })
          : Promise.resolve();
      },
    };
    const flusher = startMetricsFlusher({
      metrics,
      sink,
      logger: quietLogger().logger,
      clock: time.clock,
    });
    metrics.record(observation(T0 + 1_000));
    await time.advance(60_000 + FLUSH_DELAY_MS);
    expect(writes).toHaveLength(1);

    metrics.record(observation(T0 + 61_000));
    await time.advance(60_000);
    expect(writes).toHaveLength(1);
    expect(flusher.pending().rollups).toBe(1);

    release();
    await flusher.stop();
    expect(writes).toHaveLength(2);
    expect(totalRequests(writes)).toBe(2);
  });

  test('stop() gives up on a write that hangs instead of holding the shutdown', async () => {
    const time = fakeClock(T0);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const { logger, warnings } = quietLogger();
    const sink: MetricsSink = { write: () => new Promise<void>(() => undefined) };
    const flusher = startMetricsFlusher({ metrics, sink, logger, clock: time.clock });
    metrics.record(observation(T0 + 1_000));
    await time.advance(60_000 + FLUSH_DELAY_MS);
    const stopping = flusher.stop();
    await time.advance(STOP_WAIT_MS);
    await stopping;
    expect(warnings.map((w) => w.message)).toContain(
      'metrics flush still running at shutdown; last minute not written',
    );
  });

  test('stop() writes the current, unfinished minute too', async () => {
    const time = fakeClock(T0);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const { sink, batches } = recordingSink();
    const flusher = startMetricsFlusher({
      metrics,
      sink,
      logger: quietLogger().logger,
      clock: time.clock,
    });
    metrics.record(observation(T0 + 30_000));
    await flusher.flushNow();
    expect(batches).toHaveLength(0);
    await flusher.stop();
    expect(totalRequests(batches)).toBe(1);
  });

  test('the backlog is capped while the database is down; the oldest rows go first', async () => {
    const time = fakeClock(T0);
    const { logger, warnings } = quietLogger();
    const rollup = (i: number): RollupRow => ({
      bucketStart: new Date(T0),
      routeKey: `/r/${i}`,
      method: 'GET',
      statusClass: 2,
      platform: 'unknown',
      country: 'ZZ',
      requests: 1,
      errors: 0,
      rateLimited: 0,
      p50Ms: 1,
      p95Ms: 1,
      p99Ms: 1,
      bytesIn: 0,
      bytesOut: 0,
    });
    const big: MetricsBatch = {
      rollups: Array.from({ length: MAX_PENDING_ROLLUPS + 5 }, (_, i) => rollup(i)),
      ipRollups: Array.from({ length: MAX_PENDING_IP_ROLLUPS + 7 }, (_, i) => ({
        bucketStart: new Date(T0),
        ipPrefix: '192.0.2.0/24',
        asn: 0,
        country: 'ZZ',
        routeKey: `/ip${i}`,
        userAgentFamily: 'unknown',
        requests: 1,
        errors: 0,
        rateLimited: 0,
        status4xx: 0,
        status5xx: 0,
        p50Ms: 1,
        p95Ms: 1,
        p99Ms: 1,
        bytesOut: 0,
      })),
      samples: Array.from({ length: MAX_PENDING_SAMPLES + 3 }, (_, i) => ({
        at: new Date(T0),
        requestId: `r${i}`,
        routeKey: '/r',
        method: 'GET' as const,
        status: 500,
        latencyMs: 1,
        ipPrefix: null,
        platform: null,
        appVersion: null,
        errorCode: null,
        country: null,
        asn: 0,
        userAgentFamily: 'unknown',
      })),
    };
    let drained = false;
    const metrics: RequestMetrics = {
      record: () => undefined,
      drain: () => {
        if (drained) return { rollups: [], ipRollups: [], samples: [] };
        drained = true;
        return big;
      },
    };
    const sink: MetricsSink = { write: () => Promise.reject(new Error('down')) };
    const flusher = startMetricsFlusher({ metrics, sink, logger, clock: time.clock });
    await flusher.flushNow();
    expect(flusher.pending()).toEqual({
      rollups: MAX_PENDING_ROLLUPS,
      ipRollups: MAX_PENDING_IP_ROLLUPS,
      samples: MAX_PENDING_SAMPLES,
    });
    expect(
      warnings.find((w) => w.message.startsWith('metrics flush backlog full'))?.fields,
    ).toEqual({
      dropped_rollup_count: 5,
      dropped_ip_rollup_count: 7,
      dropped_sample_count: 3,
    });
    await flusher.stop();
  });

  test('the system clock gives real time and timers that do not hold the process open', () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1_000);
    let fired = false;
    const handle = systemClock.setTimeout(() => {
      fired = true;
    }, 10_000);
    systemClock.clearTimeout(handle);
    expect(fired).toBe(false);
  });
});

describe('mergeRollup', () => {
  const row = (requests: number, p50: number | null, p95: number | null): RollupRow => ({
    bucketStart: new Date(T0),
    routeKey: '/x',
    method: 'GET',
    statusClass: 2,
    platform: 'web',
    country: 'NG',
    requests,
    errors: 1,
    rateLimited: 2,
    p50Ms: p50,
    p95Ms: p95,
    p99Ms: p95,
    bytesIn: 3,
    bytesOut: 4,
  });

  test('sums counts, weights p50 by requests and keeps the larger p95 and p99', () => {
    expect(mergeRollup(row(1, 10, 10), row(3, 30, 50))).toMatchObject({
      requests: 4,
      errors: 2,
      rateLimited: 4,
      bytesIn: 6,
      bytesOut: 8,
      p50Ms: 25,
      p95Ms: 50,
      p99Ms: 50,
    });
  });

  test('a missing percentile takes the other side', () => {
    expect(mergeRollup(row(1, null, null), row(1, 7, 9))).toMatchObject({ p50Ms: 7, p95Ms: 9 });
    expect(mergeRollup(row(1, 7, 9), row(1, null, null))).toMatchObject({ p50Ms: 7, p95Ms: 9 });
  });

  test('P-0772: two rows of one prefix bucket merge as the rollups do', () => {
    const base = {
      bucketStart: new Date(0),
      ipPrefix: '192.0.2.0/24',
      asn: 0,
      country: 'ZZ',
      routeKey: '/r',
      userAgentFamily: 'curl',
    };
    expect(
      mergeIpRollup(
        {
          ...base,
          requests: 1,
          errors: 0,
          rateLimited: 1,
          status4xx: 1,
          status5xx: 0,
          p50Ms: 10,
          p95Ms: 10,
          p99Ms: 10,
          bytesOut: 5,
        },
        {
          ...base,
          requests: 3,
          errors: 1,
          rateLimited: 0,
          status4xx: 0,
          status5xx: 1,
          p50Ms: 30,
          p95Ms: 40,
          p99Ms: 90,
          bytesOut: 7,
        },
      ),
    ).toEqual({
      ...base,
      requests: 4,
      errors: 1,
      rateLimited: 1,
      status4xx: 1,
      status5xx: 1,
      p50Ms: 25,
      p95Ms: 40,
      p99Ms: 90,
      bytesOut: 12,
    });
    const nullP50 = {
      ...base,
      requests: 1,
      errors: 0,
      rateLimited: 0,
      status4xx: 0,
      status5xx: 0,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      bytesOut: 0,
    };
    expect(mergeIpRollup(nullP50, { ...nullP50, p50Ms: 8, p95Ms: 9, p99Ms: 9 })).toMatchObject({
      p50Ms: 8,
      p95Ms: 9,
      p99Ms: 9,
    });
  });
});
