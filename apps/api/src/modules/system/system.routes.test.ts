import { describe, expect, test } from 'bun:test';
import { WORKER_HEARTBEAT_STALE_SECONDS } from '@1minitman/contracts';
import { workerHealthRoute } from '@1minitman/contracts/routes';
import { createApp } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';
import { createCheckReadiness } from './application/check-readiness';
import {
  createCheckWorker,
  createSiteDeployerCheck,
  workerProbe,
} from './application/check-worker';
import type { DependencyProbe } from './domain/dependency-probe';

// P-1087 (TRX-863): the worker's heartbeat on `GET /health/worker` (fresh, stale, missing,
// unreadable, unread) and in `/ready` for information only; and the migrations check deciding
// `/ready` with the database and Redis. Everything in memory.

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const beat = (secondsAgo: number, version = '1.2.3') =>
  JSON.stringify({ at: new Date(NOW - secondsAgo * 1000).toISOString(), version });

const up = (name: DependencyProbe['name']): DependencyProbe => ({
  name,
  ping: () => Promise.resolve(),
});
const down = (name: DependencyProbe['name'], message: string): DependencyProbe => ({
  name,
  ping: () => Promise.reject(new Error(message)),
});

/** An app whose worker heartbeat is `raw` (null: missing), and whose migrations are `migrations`. */
const build = (raw: string | null | Error, migrations: DependencyProbe = up('migrations')) => {
  const checkWorker = createCheckWorker(
    () => (raw instanceof Error ? Promise.reject(raw) : Promise.resolve(raw)),
    () => NOW,
  );
  return createApp({
    ...testAppDeps(),
    checkReadiness: createCheckReadiness({
      database: up('database'),
      redis: up('redis'),
      migrations,
      worker: workerProbe(checkWorker),
    }),
    checkWorker,
  });
};

describe('GET /health/worker (P-1087)', () => {
  test('the contract path is the one served', () => {
    expect(workerHealthRoute.path).toBe('/health/worker');
  });

  test('a fresh heartbeat is 200 up, with its time, age and version', async () => {
    const res = await build(beat(12)).request('/health/worker');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'up',
      at: new Date(NOW - 12_000).toISOString(),
      age_seconds: 12,
      version: '1.2.3',
    });
  });

  test(`exactly ${WORKER_HEARTBEAT_STALE_SECONDS} s old is still up; one second more is 503`, async () => {
    expect(
      (await build(beat(WORKER_HEARTBEAT_STALE_SECONDS)).request('/health/worker')).status,
    ).toBe(200);
    const stale = await build(beat(WORKER_HEARTBEAT_STALE_SECONDS + 1)).request('/health/worker');
    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({
      status: 'down',
      age_seconds: WORKER_HEARTBEAT_STALE_SECONDS + 1,
      detail: `heartbeat older than ${WORKER_HEARTBEAT_STALE_SECONDS} s`,
    });
  });

  test('a missing heartbeat is 503 down', async () => {
    const res = await build(null).request('/health/worker');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'down', detail: 'no heartbeat' });
  });

  test('an unreadable heartbeat, or a Redis that cannot be read, is 503 down', async () => {
    const garbled = await build('not json').request('/health/worker');
    expect(garbled.status).toBe(503);
    expect(await garbled.json()).toEqual({ status: 'down', detail: 'heartbeat unreadable' });
    const wrongShape = await build(JSON.stringify({ at: 'yesterday' })).request('/health/worker');
    expect(wrongShape.status).toBe(503);
    const unread = await build(new Error('worker heartbeat read timed out after 1000 ms')).request(
      '/health/worker',
    );
    expect(unread.status).toBe(503);
    expect(await unread.json()).toEqual({
      status: 'down',
      detail: 'heartbeat not read',
    });
  });

  test('an app built without a worker check answers 503 not checked', async () => {
    const res = await createApp(testAppDeps()).request('/health/worker');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'down', detail: 'not checked' });
  });
});

describe('/ready with the worker and the migrations (P-1087)', () => {
  test('the worker is shown, up or down, and never changes the status or the code', async () => {
    const fresh = await build(beat(5)).request('/ready');
    expect(fresh.status).toBe(200);
    const freshBody = (await fresh.json()) as { status: string; checks: Record<string, unknown> };
    expect(freshBody.status).toBe('ready');
    expect(freshBody.checks.worker).toMatchObject({ status: 'up' });

    for (const raw of [beat(WORKER_HEARTBEAT_STALE_SECONDS + 30), null]) {
      const res = await build(raw).request('/ready');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; checks: Record<string, unknown> };
      expect(body.status).toBe('ready');
      expect(body.checks.worker).toMatchObject({ status: 'down' });
    }
  });

  test('the checks are database, redis, migrations and worker', async () => {
    const body = (await (await build(beat(5)).request('/ready')).json()) as {
      checks: Record<string, unknown>;
    };
    expect(Object.keys(body.checks).sort()).toEqual(['database', 'migrations', 'redis', 'worker']);
  });

  test('migrations behind is 503 degraded, with the name not applied', async () => {
    const res = await build(
      beat(5),
      down('migrations', 'behind: 0323_alerts_and_migration_readiness.sql is not applied'),
    ).request('/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      status: 'degraded',
      checks: {
        database: { status: 'up' },
        redis: { status: 'up' },
        migrations: {
          status: 'down',
          detail: 'behind: 0323_alerts_and_migration_readiness.sql is not applied',
        },
      },
    });
  });
});

// P-1426 (TRX-1201): the website deployer state A29's runs list shows, from the worker's heartbeat.
describe('the site deployer from the heartbeat (P-1426)', () => {
  const check = (raw: string | null | Error) =>
    createSiteDeployerCheck(
      () => (raw instanceof Error ? Promise.reject(raw) : Promise.resolve(raw)),
      () => NOW,
    )();
  const withDeployer = (secondsAgo: number, state?: string) =>
    JSON.stringify({
      ...JSON.parse(beat(secondsAgo)),
      ...(state ? { site_deployer: state } : {}),
    });

  test('configured only on a fresh heartbeat that says so', async () => {
    expect(await check(withDeployer(10, 'configured'))).toBe(true);
    expect(await check(withDeployer(WORKER_HEARTBEAT_STALE_SECONDS, 'configured'))).toBe(true);
  });

  test('not configured: the placeholder, a stale or missing heartbeat, one that does not say, an unreadable one, Redis failing', async () => {
    expect(
      await Promise.all([
        check(withDeployer(10, 'placeholder')),
        check(withDeployer(WORKER_HEARTBEAT_STALE_SECONDS + 1, 'configured')),
        check(null),
        check(withDeployer(10)),
        check('not json'),
        check(withDeployer(10, 'sometimes')),
        check(new Error('redis down')),
      ]),
    ).toEqual([false, false, false, false, false, false, false]);
  });
});
