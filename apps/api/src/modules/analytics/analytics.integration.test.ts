import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import { databaseReady } from '@1minitman/db/test-support';
import { analyticsEvents, consentRecords, devices, sessions, users } from '@1minitman/db/schema';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { screenEvents } from './domain/events';
import { createPostgresAnalyticsErasure } from './infrastructure/postgres-erasure';
import { createPostgresEventStore } from './infrastructure/postgres-event-store';
import { BATCH_MAX_KEY, createBatchLimit } from './infrastructure/batch-limit';
import { RedisClient } from 'bun';
import { createLogger } from '../../platform/logger';
import {
  createPlatformConfig,
  createPostgresConfigSource,
  createRedisConfigCache,
} from '../platform-config';

// MOD-18-API-02 on PostgreSQL 16: the event store and the erasure port, in an admin transaction
// that is always rolled back, so no row outlives a test. Every value is synthetic.

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('analytics events on PostgreSQL', () => {
  let admin: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const store = createPostgresEventStore();

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  const member = async (tx: Tx, suffix: string) => {
    const [user] = await tx
      .insert(users)
      .values({
        email: `api02-${run}-${suffix}@example.com`,
        locale: 'pcm',
        country: 'NG',
        plan: 'gold',
      })
      .returning({ id: users.id });
    return user!.id;
  };
  const sessionFor = async (tx: Tx, userId: string, withDevice: boolean) => {
    const [device] = withDevice
      ? await tx
          .insert(devices)
          .values({
            userId,
            fingerprintHash: crypto.getRandomValues(new Uint8Array(32)),
            platform: 'android',
            appVersion: '1.4.0',
          })
          .returning({ id: devices.id })
      : [undefined];
    const [session] = await tx
      .insert(sessions)
      .values({
        userId,
        deviceId: device?.id ?? null,
        authMethod: 'password',
        clientKind: 'app',
        absoluteExpiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning({ id: sessions.id });
    return session!.id;
  };
  const NOW = new Date();
  const batch = (n: number) =>
    screenEvents(
      Array.from({ length: n }, () => ({
        id: crypto.randomUUID(),
        name: 'd1.reaction.like',
        occurred_at: NOW.toISOString(),
        properties: { dropped: true },
      })),
      NOW,
    ).kept;

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'api02-tests',
    });
  });
  afterAll(() => admin.close());

  test('consent: none, granted, then withdrawn (rule 1)', async () => {
    const states = await rolledBack(async (tx) => {
      const userId = await member(tx, 'consent');
      const record = (action: 'granted' | 'withdrawn', at: string) =>
        tx.insert(consentRecords).values({
          userId,
          kind: 'analytics',
          action,
          version: 'v1',
          screenCode: 'LG6',
          createdAt: new Date(at),
        });
      const seen = [await store.hasConsent(tx, userId)];
      await record('granted', '2026-12-01T10:00:00Z');
      seen.push(await store.hasConsent(tx, userId));
      await record('withdrawn', '2026-12-02T10:00:00Z');
      seen.push(await store.hasConsent(tx, userId));
      return seen;
    });
    expect(states).toEqual([false, true, false]);
  });

  test('the context comes from the session device and the member (rule 7)', async () => {
    const [withDevice, without] = await rolledBack(async (tx) => {
      const userId = await member(tx, 'context');
      return [
        await store.contextOf(tx, userId, await sessionFor(tx, userId, true)),
        await store.contextOf(tx, userId, await sessionFor(tx, userId, false)),
      ];
    });
    expect(withDevice).toEqual({
      platform: 'android',
      appVersion: '1.4.0',
      locale: 'pcm',
      country: 'NG',
      plan: 'gold',
    });
    expect(without).toEqual({
      platform: null,
      appVersion: null,
      locale: 'pcm',
      country: 'NG',
      plan: 'gold',
    });
  });

  test('an unknown member has no context', async () => {
    const context = await rolledBack((tx) =>
      store.contextOf(tx, crypto.randomUUID(), crypto.randomUUID()),
    );
    expect(context).toEqual({
      platform: null,
      appVersion: null,
      locale: null,
      country: null,
      plan: null,
    });
  });

  test('insert writes the server fields; erasure deletes only that member (rule 10)', async () => {
    const result = await rolledBack(async (tx) => {
      const userId = await member(tx, 'insert');
      const other = await member(tx, 'other');
      const sessionId = await sessionFor(tx, userId, true);
      const context = await store.contextOf(tx, userId, sessionId);
      const written = await store.insert(tx, userId, context, batch(2));
      await store.insert(tx, other, context, batch(1));
      expect(await store.insert(tx, userId, context, [])).toBe(0);
      const rows = await tx
        .select()
        .from(analyticsEvents)
        .where(eq(analyticsEvents.userId, userId));
      const erased = await createPostgresAnalyticsErasure().eraseMember(tx, userId);
      const left = await tx.execute(sql`
        SELECT user_id FROM analytics_events WHERE user_id IN (${userId}, ${other})`);
      return {
        written,
        rows,
        erased,
        left: (left as unknown as { user_id: string }[]).map((r) => r.user_id),
        other,
      };
    });
    expect(result.written).toBe(2);
    expect(result.rows[0]).toMatchObject({
      eventName: 'd1.reaction.like',
      screenCode: 'd1',
      platform: 'android',
      appVersion: '1.4.0',
      locale: 'pcm',
      country: 'NG',
      plan: 'gold',
      properties: {},
    });
    expect(result.erased).toBe(2);
    expect(result.left).toEqual([result.other]);
  });
});

const memberUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

describe.skipIf(!(ready && memberUrl && redisUrl))(
  'migration 0032: the batch maximum (GAP-MOD18-18)',
  () => {
    test('analytics.batch_max_events is seeded not set, and the real reader gives no maximum', async () => {
      const admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'staging', max: 1 });
      const member = createDatabase({
        url: memberUrl ?? '',
        surface: 'member',
        appEnv: 'local',
        max: 1,
      });
      const redis = new RedisClient(redisUrl);
      const run = crypto.randomUUID().slice(0, 8);
      // A cache of its own, never the shared `cfg:*` keys; dropped afterwards.
      const keys = { remoteKey: `test:cfg:remote:${run}`, flagsKey: `test:cfg:flags:${run}` };
      try {
        const [row] = (await admin.db.execute(sql`
        SELECT value, value_type, is_public, source_ref, min_value, max_value, unit, group_key
          FROM remote_config WHERE key = ${BATCH_MAX_KEY}`)) as unknown as Record<
          string,
          unknown
        >[];
        expect(row).toEqual({
          value: null,
          value_type: 'int',
          is_public: false,
          source_ref: 'TRX-173',
          min_value: '1',
          max_value: null,
          unit: 'events',
          group_key: 'analytics',
        });
        const config = createPlatformConfig({
          source: createPostgresConfigSource(member),
          cache: createRedisConfigCache(redis, keys),
          logger: createLogger('error'),
        });
        expect(await createBatchLimit(config.remoteConfig).max()).toBeNull();
      } finally {
        await redis.send('DEL', [keys.remoteKey, keys.flagsKey]);
        redis.close();
        await member.close();
        await admin.close();
      }
    });
  },
);

describe('append-only (rule 9)', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
    });
  const files = sources(import.meta.dir);

  test('rule 9: the event store can only read and insert', () => {
    expect(Object.keys(createPostgresEventStore()).sort()).toEqual([
      'contextOf',
      'hasConsent',
      'insert',
    ]);
  });

  test('no module code updates analytics_events, and only the erasure port deletes', () => {
    const updates = files.filter((file) =>
      /\.update\(analyticsEvents\)|UPDATE\s+analytics_events/i.test(readFileSync(file, 'utf8')),
    );
    const deletes = files.filter((file) =>
      /\.delete\(analyticsEvents\)|DELETE\s+FROM\s+analytics_events/i.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(updates).toEqual([]);
    expect(deletes.map((file) => file.slice(import.meta.dir.length + 1))).toEqual([
      'infrastructure/postgres-erasure.ts',
    ]);
  });
});
