import { describe, expect, test } from 'bun:test';
import { createCheckReadiness } from '../application/check-readiness';
import type { DependencyProbe } from '../domain/dependency-probe';
import { PROBE_TIMEOUT_FACTOR, redisProbe } from './probes';

// P-1022 (TRX-798, coordinator ruling): a Redis PING slower than the command timeout is reported
// as slow on an `up` check and the instance stays ready; at ten times the timeout it is down.

const database: DependencyProbe = { name: 'database', ping: () => Promise.resolve() };
const migrations: DependencyProbe = { name: 'migrations', ping: () => Promise.resolve() };
const pongAfter = (ms: number) => ({
  send: () =>
    ms === Infinity
      ? new Promise<never>(() => {})
      : new Promise<string>((resolve) => setTimeout(() => resolve('PONG'), ms)),
});
const readiness = (redis: { send: () => Promise<unknown> }, timeoutMs: number | (() => number)) =>
  createCheckReadiness({ database, redis: redisProbe(redis, timeoutMs), migrations })();

describe('the Redis readiness probe (P-1022)', () => {
  test('an answer within the command timeout is up, with no detail', async () => {
    const report = await readiness(pongAfter(0), 200);
    expect(report.status).toBe('ready');
    expect(report.checks.redis.status).toBe('up');
    expect(report.checks.redis.detail).toBeUndefined();
  });

  test('a slower answer is still up and ready, and says it was slow', async () => {
    const report = await readiness(pongAfter(60), 20);
    expect(report.status).toBe('ready');
    expect(report.checks.redis).toMatchObject({ status: 'up', detail: 'slower than 20 ms' });
    expect(report.checks.redis.latency_ms).toBeGreaterThanOrEqual(20);
  });

  test('no answer is down at ten times the command timeout, and the instance is not ready', async () => {
    const started = performance.now();
    const report = await readiness(pongAfter(Infinity), 20);
    const took = performance.now() - started;
    expect(PROBE_TIMEOUT_FACTOR).toBe(10);
    expect(report.status).toBe('degraded');
    expect(report.checks.redis).toEqual({
      status: 'down',
      detail: 'redis probe timed out after 200 ms',
    });
    // Well before the readiness check's own 2 s limit.
    expect(took).toBeLessThan(1_500);
  });

  test('both limits follow the live key, read at each check', async () => {
    let timeout = 20;
    const probe = redisProbe(pongAfter(60), () => timeout);
    expect(probe.slowAfterMs?.()).toBe(20);
    timeout = 500;
    expect(probe.slowAfterMs?.()).toBe(500);
    const report = await createCheckReadiness({ database, redis: probe, migrations })();
    expect(report.checks.redis.detail).toBeUndefined();
  });
});
