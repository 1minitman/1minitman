import { createDatabase } from '@1minitman/db';
import { RedisClient } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';
import { createCheckReadiness } from '../application/check-readiness';
import { migrationsProbe, postgresProbe, redisProbe, workerHeartbeatReader } from './probes';

// Integration: needs the local PostgreSQL and Redis (`pnpm services:up`).
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const database = databaseUrl
  ? createDatabase({ url: databaseUrl, surface: 'member', appEnv: 'local', max: 1 })
  : null;
const redis = redisUrl ? new RedisClient(redisUrl) : null;
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && (!database || !redis))
  throw new Error('Probe tests need DATABASE_URL and REDIS_URL in CI');
afterAll(async () => {
  redis?.close();
  await database?.close();
});

describe.skipIf(!database)('postgres probe', () => {
  test('pings the database', async () => {
    const probe = postgresProbe(database!);
    expect(probe.name).toBe('database');
    expect(await probe.ping()).toBeUndefined();
  });
});

describe.skipIf(!redis)('redis probe', () => {
  test('pings Redis', async () => {
    const probe = redisProbe(redis!);
    expect(probe.name).toBe('redis');
    expect(await probe.ping()).toBeUndefined();
  });
});

// P-1087 (TRX-863): the migrations probe on the member API's login, through migration_applied().
describe.skipIf(!database)('migrations probe (P-1087)', () => {
  test('up when the newest migration the code knows is applied', async () => {
    const probe = migrationsProbe(database!);
    expect(probe.name).toBe('migrations');
    expect(await probe.ping()).toBeUndefined();
  });

  test('down, naming it, when the code knows a migration the database has not applied', async () => {
    const behind = migrationsProbe(database!, '9999_not_applied_yet.sql');
    await expect(behind.ping()).rejects.toThrow('behind: 9999_not_applied_yet.sql is not applied');
    const report = await createCheckReadiness({
      database: postgresProbe(database!),
      redis: { name: 'redis', ping: () => Promise.resolve() },
      migrations: behind,
    })();
    expect(report.status).toBe('degraded');
    expect(report.checks.migrations).toEqual({
      status: 'down',
      detail: 'behind: 9999_not_applied_yet.sql is not applied',
    });
  });

  test('up when the database is ahead: older code asks for an older name, which is applied', async () => {
    expect(await migrationsProbe(database!, '0001_baseline_v3_4.sql').ping()).toBeUndefined();
  });
});

// P-1087: the heartbeat read on Redis, under a key of this run (never the worker's own).
describe.skipIf(!redis)('worker heartbeat reader (P-1087)', () => {
  const key = `test:p1087:heartbeat:${process.pid}`;
  afterAll(async () => {
    await redis?.send('DEL', [key]);
  });

  test('null while the key is missing; the stored value once set', async () => {
    const read = workerHeartbeatReader(redis!, 1000, key);
    await redis!.send('DEL', [key]);
    expect(await read()).toBeNull();
    const value = JSON.stringify({ at: '2026-12-26T12:00:00.000Z', version: 'test' });
    await redis!.send('SET', [key, value, 'EX', '60']);
    expect(await read()).toBe(value);
  });
});
