import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as Sentry from '@sentry/bun';
import { createDatabase, type Database } from '@1minitman/db';
import { postgresProbe } from '../../modules/system';
import { createLogger } from '../logger';
import { FLUSH_DELAY_MS, startMetricsFlusher, type FlusherClock } from './metrics-flusher';
import { postgresMetricsSink } from './postgres-metrics-sink';
import { createRequestMetrics } from './request-metrics';
import { createSentryTelemetry, noopTelemetry } from './telemetry';
import { buildTestApp, FAKE_DSN, memoryTransport, sentSpans } from './test-support';

// MOD-00-API-09 on the local PostgreSQL as `app_api` (`pnpm services:up && pnpm db:migrate &&
// pnpm db:roles`): rollup rows land each minute, and one trace joins a request to its queries.
// Buckets sit in a random minute of 1999 so they meet no real row; every row is deleted after.
// `app_api` only upserts rollups and inserts samples (P-0595, roles.sql): the worker login, which
// purges both tables, reads the samples back and deletes the rows.
const url = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && (!url || !workerUrl)) {
  throw new Error('Observability tests need DATABASE_URL and WORKER_DATABASE_URL in CI');
}

const MINUTE = 60_000;
const T0 =
  Date.UTC(1999, 0, 1) + Math.floor(Math.random() * 500_000) * MINUTE + 7_000; /* 7 s past */

const manualClock = (start: number) => {
  let now = start;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  const clock: FlusherClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      id += 1;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  /** Moves to `at`; returns the callbacks that fell due, for the test to run and await. */
  const moveTo = (at: number) => {
    now = at;
    const due = [...timers.entries()].filter(([, t]) => t.at <= at);
    for (const [key] of due) timers.delete(key);
    return due.map(([, t]) => t.fn);
  };
  return { clock, moveTo };
};

describe.skipIf(!url || !workerUrl)('observability on PostgreSQL', () => {
  let db: Database;
  let worker: Database;
  beforeAll(() => {
    db = createDatabase({ url: url ?? '', surface: 'member', appEnv: 'local', max: 3 });
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    const from = new Date(T0 - MINUTE).toISOString();
    const to = new Date(T0 + 10 * MINUTE).toISOString();
    await worker.sql`DELETE FROM api_request_rollups WHERE bucket_start >= ${from} AND bucket_start < ${to}`;
    await worker.sql`DELETE FROM api_request_samples WHERE at >= ${from} AND at < ${to}`;
    await worker.sql`DELETE FROM api_request_ip_rollups WHERE bucket_start >= ${from} AND bucket_start < ${to}`;
    await Promise.all([db.close(), worker.close()]);
  });

  const rollups = (minute: number) =>
    db.sql<
      {
        route_key: string;
        method: string;
        status_class: number;
        requests: string;
        errors: string;
        p50_ms: number | null;
        p95_ms: number | null;
      }[]
    >`SELECT route_key, method, status_class, requests, errors, p50_ms, p95_ms
      FROM api_request_rollups WHERE bucket_start = ${new Date(minute).toISOString()}
      ORDER BY route_key, status_class`.then((rows) =>
      rows.map((r) => ({ ...r, requests: Number(r.requests), errors: Number(r.errors) })),
    );

  test('rollup rows appear each minute, and a second writer of the same bucket merges', async () => {
    const time = manualClock(T0);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    const flusher = startMetricsFlusher({
      metrics,
      sink: postgresMetricsSink(db),
      logger: createLogger('error'),
      clock: time.clock,
    });
    let databaseUp = true;
    const app = buildTestApp(
      { metrics, telemetry: noopTelemetry, now: time.clock.now },
      {
        name: 'database',
        ping: () => (databaseUp ? Promise.resolve() : Promise.reject(new Error('down'))),
      },
    );
    // `observe()` stamps each request with the injected clock.
    const at = (ms: number) => time.moveTo(ms);

    const bucket0 = T0 - 7_000;

    at(T0 + 1_000);
    await app.request('/health', { headers: { 'x-forwarded-for': '198.51.100.23' } });
    await app.request('/health');
    databaseUp = false;
    const failed = await app.request('/ready', { headers: { 'x-forwarded-for': '198.51.100.23' } });
    expect(failed.status).toBe(503);
    databaseUp = true;
    expect(await rollups(bucket0)).toEqual([]);

    // The minute boundary passes: the flush writes minute one.
    for (const fn of at(bucket0 + MINUTE + FLUSH_DELAY_MS)) fn();
    await flusher.flushNow();
    expect(await rollups(bucket0)).toEqual([
      {
        route_key: '/health',
        method: 'GET',
        status_class: 2,
        requests: 2,
        errors: 0,
        p50_ms: expect.any(Number),
        p95_ms: expect.any(Number),
      },
      {
        route_key: '/ready',
        method: 'GET',
        status_class: 5,
        requests: 1,
        errors: 1,
        p50_ms: expect.any(Number),
        p95_ms: expect.any(Number),
      },
    ]);
    const [sample] = await worker.sql<
      { route_key: string; status: number; ip_prefix: string; error_code: string | null }[]
    >`SELECT route_key, status, ip_prefix::text AS ip_prefix, error_code FROM api_request_samples
      WHERE request_id = ${failed.headers.get('x-request-id') ?? ''}`;
    expect(sample).toEqual({
      route_key: '/ready',
      status: 503,
      ip_prefix: '198.51.100.0/24',
      error_code: 'internal',
    });

    // Minute two, then another instance's rows for minute one: counts add up in place.
    await app.request('/health');
    for (const fn of at(bucket0 + 2 * MINUTE + FLUSH_DELAY_MS)) fn();
    await flusher.flushNow();
    expect((await rollups(bucket0 + MINUTE)).map((r) => [r.route_key, r.requests])).toEqual([
      ['/health', 1],
    ]);
    await postgresMetricsSink(db).write({
      ipRollups: [],
      rollups: [
        {
          bucketStart: new Date(bucket0),
          routeKey: '/health',
          method: 'GET',
          statusClass: 2,
          platform: 'unknown',
          country: 'ZZ',
          requests: 3,
          errors: 0,
          rateLimited: 0,
          p50Ms: 1_000,
          p95Ms: 9_000,
          p99Ms: 9_000,
          bytesIn: 0,
          bytesOut: 0,
        },
      ],
      samples: [],
    });
    const merged = (await rollups(bucket0)).find((r) => r.route_key === '/health');
    expect(merged?.requests).toBe(5);
    expect(merged?.p95_ms).toBe(9_000);
    expect(merged?.p50_ms).toBeGreaterThanOrEqual(600);
    await flusher.stop();
  });

  test('a database error is survived: the rows wait and land once it answers', async () => {
    const time = manualClock(T0 + 5 * MINUTE);
    const metrics = createRequestMetrics({ random: () => 0.5 });
    let broken = true;
    const real = postgresMetricsSink(db);
    const flusher = startMetricsFlusher({
      metrics,
      sink: {
        write: (batch) => (broken ? Promise.reject(new Error('ECONNREFUSED')) : real.write(batch)),
      },
      logger: createLogger('error'),
      clock: time.clock,
    });
    const app = buildTestApp({ metrics, telemetry: noopTelemetry, now: time.clock.now });
    const bucket = T0 - 7_000 + 5 * MINUTE;
    expect((await app.request('/health')).status).toBe(200);
    time.moveTo(bucket + MINUTE + FLUSH_DELAY_MS);
    await flusher.flushNow();
    expect(await rollups(bucket)).toEqual([]);
    broken = false;
    await flusher.flushNow();
    expect((await rollups(bucket)).map((r) => r.requests)).toEqual([1]);
    await flusher.stop();
  });

  // P-0772 (MOD-17-API-01): the per-prefix rows, written by app_api and merged across instances.
  test('IP rollups: one row per prefix and family, merged in place when another instance writes the same minute', async () => {
    const minute = T0 + 5 * MINUTE - (T0 % MINUTE);
    const row = (over: Record<string, unknown> = {}) => ({
      bucketStart: new Date(minute),
      ipPrefix: '198.51.100.0/24',
      asn: 0,
      country: 'NG',
      routeKey: '/v1/config',
      userAgentFamily: 'okhttp',
      requests: 2,
      errors: 0,
      rateLimited: 1,
      status4xx: 1,
      status5xx: 0,
      p50Ms: 10,
      p95Ms: 20,
      p99Ms: 20,
      bytesOut: 100,
      ...over,
    });
    const sink = postgresMetricsSink(db);
    await sink.write({ rollups: [], ipRollups: [row()], samples: [] });
    await sink.write({
      rollups: [],
      ipRollups: [
        row({
          requests: 6,
          errors: 2,
          rateLimited: 0,
          status4xx: 0,
          status5xx: 2,
          p50Ms: 30,
          p95Ms: 15,
          p99Ms: 90,
          bytesOut: 50,
        }),
        row({ ipPrefix: '2001:db8:1::/48', userAgentFamily: 'curl', requests: 1 }),
      ],
      samples: [],
    });
    const read = await worker.sql<
      {
        ip_prefix: string;
        user_agent_family: string;
        asn: number;
        requests: string;
        errors: string;
        rate_limited: string;
        status_4xx: string;
        status_5xx: string;
        p50_ms: number;
        p95_ms: number;
        p99_ms: number;
        bytes_out: string;
      }[]
    >`SELECT ip_prefix::text AS ip_prefix, user_agent_family, asn, requests, errors, rate_limited,
         status_4xx, status_5xx, p50_ms, p95_ms, p99_ms, bytes_out
    FROM api_request_ip_rollups WHERE bucket_start = ${new Date(minute).toISOString()}
   ORDER BY ip_prefix`;
    expect(read.map((r) => ({ ...r }))).toEqual([
      {
        ip_prefix: '198.51.100.0/24',
        user_agent_family: 'okhttp',
        asn: 0,
        requests: '8',
        errors: '2',
        rate_limited: '1',
        status_4xx: '1',
        status_5xx: '2',
        // (10 × 2 + 30 × 6) / 8 = 25; p95 and p99 keep the larger.
        p50_ms: 25,
        p95_ms: 20,
        p99_ms: 90,
        bytes_out: '150',
      },
      expect.objectContaining({
        ip_prefix: '2001:db8:1::/48',
        user_agent_family: 'curl',
        requests: '1',
      }),
    ]);
  });
});

describe.skipIf(!url)(
  'one trace joins a request to its queries (Sentry, in-memory transport)',
  () => {
    const sent = memoryTransport();
    let db: Database;
    const telemetry = createSentryTelemetry({
      dsn: FAKE_DSN,
      environment: 'local',
      release: 'test',
      tracesSampleRate: 1,
      transport: sent.transport,
    });
    beforeAll(() => {
      db = createDatabase({
        url: url ?? '',
        surface: 'member',
        appEnv: 'local',
        max: 2,
        instrument: telemetry.instrumentSql,
      });
    });
    afterAll(async () => {
      await db.close();
      await Sentry.close(100);
    });

    // The query text is sanitised by the SDK: literals become `?` and parameters stay `$n`.
    test('GET /ready and its SELECT share one trace, the query a child of the request span', async () => {
      const app = buildTestApp({ metrics: createRequestMetrics(), telemetry }, postgresProbe(db));
      const res = await app.request('/ready');
      expect(res.status).toBe(200);
      // A query outside any request makes no span (requireParentSpan).
      await db.sql`SELECT 2 AS outside_request`;
      expect(await telemetry.flush(2_000)).toBe(true);

      const spans = sentSpans(sent.items());
      const request = spans.find((s) => s.is_segment && s.name === 'GET /ready');
      expect(request).toBeDefined();
      const queries = spans.filter((s) => s.attributes['sentry.op']?.value === 'db');
      expect(
        queries.map((s) => [s.attributes['db.query.text']?.value, s.trace_id, s.parent_span_id]),
      ).toEqual([['SELECT ?', request?.trace_id, request?.span_id]]);
    });
  },
);
