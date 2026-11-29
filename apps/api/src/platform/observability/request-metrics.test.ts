import { describe, expect, test } from 'bun:test';
import {
  createRequestMetrics,
  minuteStart,
  noopRequestMetrics,
  type RequestObservation,
} from './request-metrics';

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);

const observation = (overrides: Partial<RequestObservation> = {}): RequestObservation => ({
  at: T0 + 5_000,
  requestId: 'req-1',
  routeKey: '/v1/things/:id',
  method: 'GET',
  status: 200,
  latencyMs: 10,
  platform: 'ios',
  country: 'NG',
  bytesIn: 0,
  bytesOut: 100,
  ipPrefix: '192.0.2.0/24',
  appVersion: '1.2.3',
  errorCode: null,
  ...overrides,
});

describe('request metrics', () => {
  test('one bucket per minute, route, method, status class, platform and country', () => {
    const metrics = createRequestMetrics({ random: () => 0.5 });
    metrics.record(observation());
    metrics.record(observation({ status: 204, latencyMs: 30 }));
    metrics.record(observation({ status: 404 }));
    metrics.record(observation({ country: 'GH' }));
    metrics.record(observation({ at: T0 + 61_000 }));

    const { rollups } = metrics.drain(Number.POSITIVE_INFINITY);
    expect(rollups).toHaveLength(4);
    const first = rollups.find(
      (r) => r.statusClass === 2 && r.country === 'NG' && r.bucketStart.getTime() === T0,
    );
    expect(first).toMatchObject({
      routeKey: '/v1/things/:id',
      method: 'GET',
      platform: 'ios',
      requests: 2,
      errors: 0,
      rateLimited: 0,
      bytesOut: 200,
      p50Ms: 10,
      p95Ms: 30,
      p99Ms: 30,
    });
  });

  test('counts 5xx as errors and 429 as rate limited', () => {
    const metrics = createRequestMetrics({ random: () => 0.5 });
    metrics.record(observation({ status: 503 }));
    metrics.record(observation({ status: 500 }));
    metrics.record(observation({ status: 429 }));
    const { rollups } = metrics.drain(Number.POSITIVE_INFINITY);
    expect(rollups.find((r) => r.statusClass === 5)).toMatchObject({ requests: 2, errors: 2 });
    expect(rollups.find((r) => r.statusClass === 4)).toMatchObject({ requests: 1, rateLimited: 1 });
  });

  test('nearest-rank percentiles over the minute', () => {
    const metrics = createRequestMetrics({ random: () => 0.5 });
    for (let ms = 1; ms <= 100; ms += 1) metrics.record(observation({ latencyMs: ms }));
    const [row] = metrics.drain(Number.POSITIVE_INFINITY).rollups;
    expect(row).toMatchObject({ p50Ms: 50, p95Ms: 95, p99Ms: 99, requests: 100 });
  });

  test('drain takes only the minutes that started before the boundary', () => {
    const metrics = createRequestMetrics({ random: () => 0.5 });
    metrics.record(observation());
    metrics.record(observation({ at: T0 + 60_000 }));
    expect(metrics.drain(T0 + 60_000).rollups.map((r) => r.bucketStart.getTime())).toEqual([T0]);
    expect(metrics.drain(T0 + 60_000).rollups).toEqual([]);
    expect(metrics.drain(T0 + 120_000).rollups).toHaveLength(1);
  });

  test('samples every 5xx and 1% of the rest [SQL]', () => {
    let next = 0.5;
    const metrics = createRequestMetrics({ random: () => next });
    metrics.record(observation({ status: 500, errorCode: 'internal', requestId: 'r-500' }));
    metrics.record(observation({ requestId: 'r-skip' }));
    next = 0.009;
    metrics.record(observation({ requestId: 'r-kept', platform: 'unknown' }));
    const { samples } = metrics.drain(Number.POSITIVE_INFINITY);
    expect(samples.map((s) => s.requestId)).toEqual(['r-500', 'r-kept']);
    expect(samples[0]).toMatchObject({
      status: 500,
      errorCode: 'internal',
      ipPrefix: '192.0.2.0/24',
    });
    expect(samples[1]?.platform).toBeNull();
  });

  test('an odd status or latency is clamped, not thrown', () => {
    const metrics = createRequestMetrics({ random: () => 0.5 });
    metrics.record(observation({ status: 99, latencyMs: -4, bytesIn: -1 }));
    const [row] = metrics.drain(Number.POSITIVE_INFINITY).rollups;
    expect(row).toMatchObject({ statusClass: 5, p50Ms: 0, bytesIn: 0 });
  });

  test('a broken observation never throws', () => {
    const metrics = createRequestMetrics();
    expect(() => metrics.record(null as unknown as RequestObservation)).not.toThrow();
  });

  test('minuteStart floors to the minute; the no-op records nothing', () => {
    expect(minuteStart(T0 + 59_999)).toBe(T0);
    noopRequestMetrics.record(observation());
    expect(noopRequestMetrics.drain(Number.POSITIVE_INFINITY)).toEqual({
      rollups: [],
      samples: [],
    });
  });
});
