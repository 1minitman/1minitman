import { WORKER_HEARTBEAT_KEY } from '@1minitman/contracts';
import { LATEST_MIGRATION, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { withTimeout } from '../../../platform/realtime';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { DependencyProbe } from '../domain/dependency-probe';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

/** P-1022 (TRX-798): the Redis probe gives up at this many times the command timeout. */
export const PROBE_TIMEOUT_FACTOR = 10;

export const postgresProbe = (database: Database): DependencyProbe => ({
  name: 'database',
  ping: async () => {
    await database.sql`SELECT 1`;
  },
});

/**
 * P-1022 (TRX-798, coordinator ruling): a PING slower than the live
 * `vendors.redis.command_timeout_ms` is reported as slow on an `up` check, and the instance stays
 * ready; at `PROBE_TIMEOUT_FACTOR` times that it fails (`down`, 503). The readiness check's own
 * 2 s limit still applies, so the effective failure point is min(10 × the timeout, 2 s).
 */
export const redisProbe = (
  redis: Pick<RedisClient, 'send'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): DependencyProbe => ({
  name: 'redis',
  ping: async () => {
    await withTimeout(
      redis.send('PING', []),
      () => PROBE_TIMEOUT_FACTOR * liveValue(timeoutMs),
      'redis probe',
    );
  },
  slowAfterMs: () => liveValue(timeoutMs),
});

/**
 * P-1087 (TRX-863, TRX-012 "database, Redis, migrations"): `down` while the newest migration this
 * code knows (`LATEST_MIGRATION`, generated from the migrations folder) is not in
 * schema_migrations. Asked through migration_applied() (migration 0323), as the ledger is closed
 * to app_api. Only that name is asked, so a database ahead of the code (a rolling deploy, or a
 * rollback to older code) passes.
 */
export const migrationsProbe = (
  database: Database,
  latest: string = LATEST_MIGRATION,
): DependencyProbe => ({
  name: 'migrations',
  ping: async () => {
    const [row] = await database.sql<{ applied: boolean }[]>`
      SELECT migration_applied(${latest}) AS applied`;
    if (!row?.applied) throw new Error(`behind: ${latest} is not applied`);
  },
});

/**
 * P-1087 (TRX-863): reads the worker's heartbeat key, bounded as the Redis probe is
 * (`PROBE_TIMEOUT_FACTOR` times the live command timeout). Null when the key is missing.
 */
export const workerHeartbeatReader =
  (
    redis: Pick<RedisClient, 'send'>,
    timeoutMs: LiveNumber = defaultRedisCommandTimeout,
    key: string = WORKER_HEARTBEAT_KEY,
  ) =>
  async (): Promise<string | null> => {
    const value: unknown = await withTimeout(
      redis.send('GET', [key]),
      () => PROBE_TIMEOUT_FACTOR * liveValue(timeoutMs),
      'worker heartbeat read',
    );
    return typeof value === 'string' ? value : null;
  };
