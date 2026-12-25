import { describe, expect, test } from 'bun:test';
import { NetworkLiveSampleSchema } from '@1minitman/contracts';
import { createRequestMetrics, type SampleRow } from '../../platform/observability/request-metrics';
import { NETWORK_SAMPLES_CHANNEL } from '../../platform/realtime/channels';
import { createLiveSamplePublisher, matchesLiveFilters, toLiveSample } from './index';

// MOD-17-API-03b (P-0845, TRX-619): what crosses Redis, when it is published, and that Redis
// failing never reaches a request or the flusher's batch (coordinator, 22 Dec 2026).

const row = (over: Partial<SampleRow> = {}): SampleRow => ({
  at: new Date('2026-12-22T10:00:00.000Z'),
  requestId: 'req-secret-id',
  routeKey: 'GET /v1/me',
  method: 'GET',
  status: 503,
  latencyMs: 42,
  ipPrefix: '192.0.2.0/24',
  platform: 'ios',
  appVersion: '1.2.3',
  errorCode: 'dependency_unavailable',
  country: 'NG',
  asn: 0,
  userAgentFamily: 'okhttp',
  ...over,
});

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('network live: the samples sent to the Live view', () => {
  test('rule 10: only what the Live table shows crosses Redis: no request id, ASN, user agent or address', () => {
    const sample = toLiveSample(row());
    expect(NetworkLiveSampleSchema.parse(sample)).toEqual(sample);
    expect(Object.keys(sample).sort()).toEqual(
      [
        'app_version',
        'at',
        'country',
        'error_code',
        'ip_prefix',
        'latency_ms',
        'method',
        'platform',
        'route_key',
        'sampled',
        'status',
      ].sort(),
    );
    expect(JSON.stringify(sample)).not.toContain('req-secret-id');
    expect(JSON.stringify(sample)).not.toContain('okhttp');
    expect(sample.sampled).toBe(true);
  });

  test('§3.2: the Live filters: route, status class, platform and country', () => {
    const sample = toLiveSample(row());
    expect(matchesLiveFilters(sample, {})).toBe(true);
    expect(matchesLiveFilters(sample, { status_class: 5, country: 'NG' })).toBe(true);
    expect(matchesLiveFilters(sample, { status_class: 2 })).toBe(false);
    expect(matchesLiveFilters(sample, { platform: 'android' })).toBe(false);
    expect(matchesLiveFilters(sample, { route_key: 'GET /v1/other' })).toBe(false);
  });

  test('§4.2: published only while some stream is open; whether one is open is asked at most once a second', async () => {
    const published: string[] = [];
    let open = 0;
    let asked = 0;
    let clock = 0;
    const publisher = createLiveSamplePublisher({
      relay: {
        publish: (channel, text) => {
          expect(channel).toBe(NETWORK_SAMPLES_CHANNEL);
          published.push(text);
          return Promise.resolve();
        },
      },
      watchers: () => {
        asked += 1;
        return Promise.resolve(open);
      },
      logger: quiet,
      now: () => clock,
    });
    publisher.offer(row());
    await settle();
    expect(published).toEqual([]);
    open = 1;
    clock += 500;
    publisher.offer(row()); // inside the second: not asked again, still "no one"
    await settle();
    expect([published.length, asked]).toEqual([0, 1]);
    clock += 600;
    publisher.offer(row()); // asks again; the answer applies from the next sample
    await settle();
    publisher.offer(row());
    await settle();
    expect([published.length, asked]).toEqual([1, 2]);
    expect(JSON.parse(published[0]!)).toEqual(toLiveSample(row()));
  });

  test('how often it asks is network.live_watch_check_ms, read on each sample (P-1003)', async () => {
    let asked = 0;
    let clock = 0;
    let checkMs = 1_000;
    const publisher = createLiveSamplePublisher({
      relay: { publish: () => Promise.resolve() },
      watchers: () => {
        asked += 1;
        return Promise.resolve(0);
      },
      logger: quiet,
      now: () => clock,
      checkMs: () => checkMs,
    });
    publisher.offer(row());
    await settle();
    clock += 300;
    publisher.offer(row());
    await settle();
    expect(asked).toBe(1);
    // Lowered to 250 ms: 300 ms after the last check is enough to ask again.
    checkMs = 250;
    publisher.offer(row());
    await settle();
    expect(asked).toBe(2);
  });

  test('Redis down: the publisher never throws, the request is recorded, and the flusher still gets every sample', async () => {
    const warnings: string[] = [];
    const publisher = createLiveSamplePublisher({
      relay: { publish: () => Promise.reject(new Error('redis down')) },
      watchers: () => Promise.reject(new Error('redis down')),
      logger: { ...(quiet as object), warn: (message: string) => warnings.push(message) } as never,
    });
    const metrics = createRequestMetrics({ random: () => 0, onSample: publisher.offer });
    const observation = {
      at: Date.UTC(2026, 11, 22, 10, 0, 1),
      requestId: 'r1',
      routeKey: 'GET /v1/me',
      method: 'GET' as const,
      status: 200,
      latencyMs: 12,
      ipPrefix: '192.0.2.0/24',
      platform: 'ios',
      appVersion: '1.2.3',
      errorCode: null,
      country: 'NG',
      userAgentFamily: 'okhttp',
      bytesIn: 0,
      bytesOut: 10,
    };
    expect(() => metrics.record(observation)).not.toThrow();
    await settle();
    expect(publisher.watching()).toBe(false);
    expect(warnings).toEqual(['network live: watchers unknown, stream paused']);
    // A hook that throws outright is dropped too.
    const throwing = createRequestMetrics({
      random: () => 0,
      onSample: () => {
        throw new Error('boom');
      },
    });
    expect(() => throwing.record({ ...observation, requestId: 'r2' })).not.toThrow();
    for (const m of [metrics, throwing]) {
      const batch = m.drain(Number.POSITIVE_INFINITY);
      expect(batch.samples).toHaveLength(1);
      expect(batch.rollups).toHaveLength(1);
    }
  });
});
