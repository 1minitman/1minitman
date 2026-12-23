import { createDatabase } from '@1minitman/db';
import { featureFlagOverrides } from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../platform/logger';
import {
  CONFIG_CACHE_TTL_SECONDS,
  createPlatformConfig,
  createPlatformConfigModule,
  createPostgresConfigSource,
  createRedisConfigCache,
} from './index';

// Integration: needs the local PostgreSQL and Redis (`pnpm services:up`, `pnpm db:migrate`).
// The test member and its override are deleted afterwards. The cache uses keys of its own
// (`test:cfg:*:<run>`), never the shared `cfg:*`, and drops them. Seeded config rows are never edited.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Platform-config tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI',
  );
}

const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().slice(0, 8);
const REMOTE_KEY = `test:cfg:remote:${run}`;
const FLAGS_KEY = `test:cfg:flags:${run}`;
const dropCache = () => redis?.send('DEL', [REMOTE_KEY, FLAGS_KEY]);
const testCache = () =>
  createRedisConfigCache(redis!, { remoteKey: REMOTE_KEY, flagsKey: FLAGS_KEY });
const testConfig = () =>
  createPlatformConfig({
    source: createPostgresConfigSource(database!),
    cache: testCache(),
    logger: createLogger('error'),
  });

afterAll(async () => {
  await dropCache();
  redis?.close();
  await database?.close();
  await admin?.close();
});

describe.skipIf(!ready)('the config domain on PostgreSQL and Redis', () => {
  test('the seeded public config: set public keys only, typed (rules 1 and 2)', async () => {
    await dropCache();
    const config = testConfig();
    const rows = await createPostgresConfigSource(database!).loadRemoteConfig();
    const values = await config.remoteConfig.publicValues();
    const expected = rows.filter((row) => row.isPublic && row.value !== null).map((row) => row.key);
    expect(Object.keys(values).sort()).toEqual(expected.sort());
    expect(values['app.recommended_update_snooze_days']).toBe(3);
    expect(values).not.toHaveProperty('admin.invite_valid_hours');
    expect(await config.remoteConfig.get('admin.invite_valid_hours')).toBeNumber();
  });

  test('P-0901: billing.web_app_url is left out of the public config while null, and served once set', async () => {
    await dropCache();
    expect(await testConfig().remoteConfig.publicValues()).not.toHaveProperty(
      'billing.web_app_url',
    );
    await admin!.db.execute(sql`
      UPDATE remote_config SET value = '"https://billing.example.test"'::jsonb
       WHERE key = 'billing.web_app_url'`);
    try {
      await dropCache();
      expect((await testConfig().remoteConfig.publicValues())['billing.web_app_url']).toBe(
        'https://billing.example.test',
      );
    } finally {
      await admin!.db.execute(sql`
        UPDATE remote_config SET value = 'null'::jsonb WHERE key = 'billing.web_app_url'`);
      await dropCache();
    }
  });

  test('rule 3: the snapshot is cached as one hash per kind, living at most 60 s', async () => {
    await dropCache();
    const config = testConfig();
    await config.remoteConfig.publicValues();
    await config.flags.evaluate({});
    await Bun.sleep(50);
    const fields = (await redis!.send('HLEN', [REMOTE_KEY])) as number;
    expect(fields).toBe((await createPostgresConfigSource(database!).loadRemoteConfig()).length);
    for (const key of [REMOTE_KEY, FLAGS_KEY]) {
      const ttl = (await redis!.send('TTL', [key])) as number;
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(CONFIG_CACHE_TTL_SECONDS);
    }
    const cache = testCache();
    const cached = await cache.readRemoteConfig();
    expect(cached?.find((row) => row.key === 'app.recommended_update_snooze_days')).toEqual({
      key: 'app.recommended_update_snooze_days',
      value: 3,
      valueType: 'int',
      isPublic: true,
    });
    expect((await cache.readFlags())?.length).toBeGreaterThan(0);
  });

  test('a refill replaces the whole hash, and an empty snapshot leaves no hash', async () => {
    const cache = testCache();
    await cache.writeRemoteConfig([
      { key: 'a', value: 1, valueType: 'int', isPublic: true },
      { key: 'b', value: null, valueType: 'int', isPublic: true },
    ]);
    await cache.writeRemoteConfig([{ key: 'a', value: 2, valueType: 'int', isPublic: true }]);
    expect(await cache.readRemoteConfig()).toEqual([
      { key: 'a', value: 2, valueType: 'int', isPublic: true },
    ]);
    await cache.writeRemoteConfig([]);
    expect(await cache.readRemoteConfig()).toBeNull();
  });

  test('Redis unreachable: config and flags still come from the database', async () => {
    const dead = new RedisClient('redis://127.0.0.1:1', { autoReconnect: false });
    const config = createPlatformConfigModule({
      database: database!,
      redis: dead,
      logger: createLogger('error'),
    });
    expect(await config.remoteConfig.getOr('app.recommended_update_snooze_days', 0)).toBe(3);
    expect(await config.flags.isOn('locale.pcm', {})).toBe(true);
    dead.close();
  });

  test("rule 8: a member's override row is read and wins, except over a killed kill switch", async () => {
    // `users` is MOD-03's table and has no model yet, so the test member is written in SQL.
    const [member] = (await admin!.db.execute(
      sql`INSERT INTO users (email, first_name)
            VALUES (${`test.${crypto.randomUUID()}@example.test`}, 'Test') RETURNING id`,
    )) as unknown as { id: string }[];
    try {
      // Seeds: locale.fr is off and not a kill switch; calls.enabled is a kill switch, off.
      await admin!.db.insert(featureFlagOverrides).values([
        { flagKey: 'locale.fr', userId: member!.id, enabled: true, reason: 'test' },
        { flagKey: 'calls.enabled', userId: member!.id, enabled: true, reason: 'test' },
      ]);
      const source = createPostgresConfigSource(database!);
      expect(await source.loadOverrides(member!.id)).toEqual(
        new Map([
          ['locale.fr', true],
          ['calls.enabled', true],
        ]),
      );
      await dropCache();
      const config = testConfig();
      expect(await config.flags.isOn('locale.fr', { userId: member!.id })).toBe(true);
      expect(await config.flags.isOn('locale.fr', {})).toBe(false);
      // GAP-MOD02-14: an off kill switch stays off, the override notwithstanding.
      expect(await config.flags.isOn('calls.enabled', { userId: member!.id })).toBe(false);
    } finally {
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin!.db.execute(sql`DELETE FROM users WHERE id = ${member!.id}`),
        adminUrl,
      );
    }
  });
});
