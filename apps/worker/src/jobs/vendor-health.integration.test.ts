import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  checkVendors,
  REDIS_VENDOR,
  VENDOR_DOWN_TYPE,
  VENDOR_FAILOVER_TYPE,
  VENDOR_RECOVERED_TYPE,
  type Fetch,
  type ProbeRedis,
} from './vendor-health';

// `vendor.health` on PostgreSQL (MOD-02-WRK-01, GAP-MOD02-32, GAP-MOD02-33). Each test runs in a
// REPEATABLE READ transaction that is rolled back: it gives two vendors a probe_url and removes
// every other one, removes the probes of those two (other suites' probe rows are not touched) and
// adds a synthetic super admin. Other suites (another package's, in parallel) can hold live super
// admins too, so a notice is counted against the bells it wrote, never against a fixed number. Nothing leaves the transaction, and nothing is fetched: the
// fetcher answers by host.
const ROLLBACK = new Error('rollback');

describe.skipIf(!databaseTestsReady)('vendor.health on PostgreSQL', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(() => database.close());

  const status: Record<string, number | Error> = {};
  const fetcher: Fetch = (input) => {
    const answer = status[new URL(input).host] ?? 200;
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(new Response(null, { status: answer }));
  };

  const rolledBack = async (run: (tx: QuerySql, adminId: string) => Promise<void>) => {
    await database.sql
      .begin('isolation level repeatable read', async (tx) => {
        await tx`UPDATE vendor_settings SET settings = settings - 'probe_url'
                  WHERE settings ? 'probe_url'`;
        await tx`UPDATE vendor_settings
                    SET settings = settings || jsonb_build_object('probe_url', 'https://' || vendor || '.probe.test/ping')
                  WHERE vendor IN ('termii', 'whatsapp')`;
        await tx`DELETE FROM vendor_health_checks WHERE vendor IN ('termii', 'whatsapp', 'redis')`;
        const adminId = crypto.randomUUID();
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          VALUES (${adminId}, ${`vh-${adminId}@example.com`}, 'Test Admin', 'Tester', 'active',
                  'not-a-real-hash')`;
        await tx`
          INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
          SELECT ${adminId}, id, 'global' FROM admin_roles WHERE key = 'super_admin'`;
        await run(tx, adminId);
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
  };
  const bell = (tx: QuerySql, adminId: string, type = VENDOR_FAILOVER_TYPE) =>
    tx<{ type: string; priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT type, priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${adminId} AND type = ${type} ORDER BY created_at, id`;
  /** Every bell written for one notice, whoever holds it. */
  const bellsFor = async (tx: QuerySql, dedupeKey: string) => {
    const [row] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_notifications WHERE dedupe_key = ${dedupeKey}`;
    return row!.n;
  };
  const run = (tx: QuerySql, signal?: AbortSignal) =>
    checkVendors(tx, { fetcher, logger: recordingLogger(), ...(signal ? { signal } : {}) });

  test('one row per vendor with a probe_url, and none for the others', async () => {
    status['termii.probe.test'] = 503;
    status['whatsapp.probe.test'] = new TypeError('refused');
    await rolledBack(async (tx) => {
      expect(await run(tx)).toEqual({
        probed: 2,
        failed: 2,
        changed: null,
        notified: 0,
        down: [],
        recovered: [],
      });
      const rows = await tx<{ vendor: string; ok: boolean; detail: string; latency: boolean }[]>`
        SELECT vendor, ok, detail, latency_ms >= 0 AS latency FROM vendor_health_checks
         WHERE vendor IN ('termii', 'whatsapp')
         ORDER BY vendor`;
      expect(rows.map((row) => ({ ...row }))).toEqual([
        { vendor: 'termii', ok: false, detail: 'http_503', latency: true },
        { vendor: 'whatsapp', ok: false, detail: 'network', latency: true },
      ]);
    });
  });

  test('the primary failing threshold times turns failover on once, and threshold good probes turn it off', async () => {
    status['whatsapp.probe.test'] = 200;
    await rolledBack(async (tx, adminId) => {
      status['termii.probe.test'] = 503;
      expect((await run(tx)).changed).toBeNull();
      expect((await run(tx)).changed).toBeNull();
      const on = await run(tx);
      expect(on.changed).toBe('on');
      // Still failing: no new change and no second bell.
      expect((await run(tx)).changed).toBeNull();
      const [first] = await tx<{ id: string }[]>`
        SELECT min(id)::text AS id FROM vendor_health_checks WHERE vendor = 'termii'`;
      // One bell per super admin: the count returned is the bells written, the test's admin among them.
      expect(on.notified).toBeGreaterThanOrEqual(1);
      expect(on.notified).toBe(await bellsFor(tx, `vendor.failover:on:${first!.id}`));
      expect((await bell(tx, adminId)).map((row) => ({ ...row }))).toEqual([
        {
          type: VENDOR_FAILOVER_TYPE,
          priority: 1,
          title: 'termii → twilio',
          link: '/platform/vendors',
          dedupe_key: `vendor.failover:on:${first!.id}`,
        },
      ]);

      status['termii.probe.test'] = 200;
      expect((await run(tx)).changed).toBeNull();
      expect((await run(tx)).changed).toBeNull();
      const off = await run(tx);
      expect(off.changed).toBe('off');
      expect(off.notified).toBe(on.notified);
      expect(off.notified).toBe(await bellsFor(tx, `vendor.failover:off:${first!.id}`));
      const rows = await bell(tx, adminId);
      expect(rows.map((row) => [row.title, row.dedupe_key])).toEqual([
        ['termii → twilio', `vendor.failover:on:${first!.id}`],
        ['twilio → termii', `vendor.failover:off:${first!.id}`],
      ]);
    });
  });

  test('a stop before the probes end writes nothing', async () => {
    const stop = new AbortController();
    stop.abort();
    await rolledBack(async (tx) => {
      expect(await run(tx, stop.signal)).toEqual({
        probed: 0,
        failed: 0,
        changed: null,
        notified: 0,
        down: [],
        recovered: [],
      });
      const [count] = await tx<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM vendor_health_checks WHERE vendor IN ('termii', 'whatsapp')`;
      expect(count!.n).toBe(0);
    });
  });

  // P-1087 (TRX-863): every probed vendor, not only the OTP primary, at the seeded
  // `vendor.down_threshold` (3; the worker login cannot change it).
  const fail = async (tx: QuerySql, times: number) => {
    status['whatsapp.probe.test'] = 503;
    for (let n = 0; n < times; n += 1) await run(tx);
  };

  test('vendor.down after threshold failed probes in a row, once per outage; vendor.recovered on the first good probe, once', async () => {
    status['termii.probe.test'] = 200;
    await rolledBack(async (tx, adminId) => {
      status['whatsapp.probe.test'] = 503;
      expect((await run(tx)).down).toEqual([]);
      expect((await run(tx)).down).toEqual([]);
      const third = await run(tx);
      expect(third.down).toEqual(['whatsapp']);
      // Still down: no second notice for the same outage.
      expect((await run(tx)).down).toEqual([]);
      const [start] = await tx<{ id: string }[]>`
        SELECT min(id)::text AS id FROM vendor_health_checks WHERE vendor = 'whatsapp'`;
      expect((await bell(tx, adminId, VENDOR_DOWN_TYPE)).map((row) => ({ ...row }))).toEqual([
        {
          type: VENDOR_DOWN_TYPE,
          priority: 1,
          title: 'whatsapp',
          link: '/platform/vendors',
          dedupe_key: `vendor.down:whatsapp:${start!.id}`,
        },
      ]);
      expect(await bellsFor(tx, `vendor.down:whatsapp:${start!.id}`)).toBeGreaterThanOrEqual(1);

      status['whatsapp.probe.test'] = 200;
      const back = await run(tx);
      expect(back.recovered).toEqual(['whatsapp']);
      expect((await run(tx)).recovered).toEqual([]);
      expect((await bell(tx, adminId, VENDOR_RECOVERED_TYPE)).map((row) => ({ ...row }))).toEqual([
        {
          type: VENDOR_RECOVERED_TYPE,
          priority: 2,
          title: 'whatsapp',
          link: '/platform/vendors',
          dedupe_key: `vendor.recovered:whatsapp:${start!.id}`,
        },
      ]);
      // A vendor that never failed is told about neither.
      expect(await bell(tx, adminId, VENDOR_DOWN_TYPE)).toHaveLength(1);
      const termii = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_notifications
         WHERE admin_id = ${adminId} AND dedupe_key LIKE 'vendor.%:termii:%'`;
      expect(termii[0]!.n).toBe(0);
    });
  });

  test('a second outage is told again; fewer failures than the threshold, and a good probe after them, are not', async () => {
    status['termii.probe.test'] = 200;
    await rolledBack(async (tx, adminId) => {
      await fail(tx, 2);
      status['whatsapp.probe.test'] = 200;
      // Two failures, then good: no outage, nothing recovered.
      const good = await run(tx);
      expect([good.down, good.recovered]).toEqual([[], []]);
      await fail(tx, 2);
      expect((await run(tx)).down).toEqual(['whatsapp']);
      status['whatsapp.probe.test'] = 200;
      expect((await run(tx)).recovered).toEqual(['whatsapp']);
      await fail(tx, 2);
      expect((await run(tx)).down).toEqual(['whatsapp']);
      expect((await bell(tx, adminId, VENDOR_DOWN_TYPE)).length).toBe(2);
      expect((await bell(tx, adminId, VENDOR_RECOVERED_TYPE)).length).toBe(1);
    });
  });
});

// P-1096 (TRX-870): the Redis PING, recorded as vendor 'redis' (migration 0325), raises
// `vendor.down` and `vendor.recovered` like any probed vendor. Redis is faked: nothing connects.
describe.skipIf(!databaseTestsReady)('vendor.health pings Redis (P-1096)', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(() => database.close());

  const fetcher: Fetch = () => Promise.resolve(new Response(null, { status: 200 }));
  let answer: 'pong' | 'refuse' | 'hang' = 'pong';
  const redis: ProbeRedis = {
    send: () => {
      if (answer === 'pong') return Promise.resolve('PONG');
      if (answer === 'refuse') {
        return Promise.reject(new Error('connect ECONNREFUSED redis://:secret@10.0.0.9:6379'));
      }
      return new Promise(() => undefined);
    },
    close: () => undefined,
  };

  /** As above: one vendor with a probe_url, the 'redis' rows removed, a synthetic super admin. */
  const rolledBack = async (run: (tx: QuerySql, adminId: string) => Promise<void>) => {
    await database.sql
      .begin('isolation level repeatable read', async (tx) => {
        await tx`UPDATE vendor_settings SET settings = settings - 'probe_url'
                  WHERE settings ? 'probe_url'`;
        await tx`UPDATE vendor_settings
                    SET settings = settings || jsonb_build_object('probe_url', 'https://' || vendor || '.probe.test/ping')
                  WHERE vendor = 'termii'`;
        await tx`DELETE FROM vendor_health_checks WHERE vendor IN ('termii', 'redis')`;
        const adminId = crypto.randomUUID();
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          VALUES (${adminId}, ${`vh-${adminId}@example.com`}, 'Test Admin', 'Tester', 'active',
                  'not-a-real-hash')`;
        await tx`
          INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
          SELECT ${adminId}, id, 'global' FROM admin_roles WHERE key = 'super_admin'`;
        await run(tx, adminId);
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
  };
  const run = (tx: QuerySql, client: ProbeRedis | null = redis) =>
    checkVendors(tx, { fetcher, logger: recordingLogger(), redis: client, timeoutMs: 50 });
  const redisRows = (tx: QuerySql) =>
    tx<{ ok: boolean; detail: string; latency: boolean }[]>`
      SELECT ok, detail, latency_ms >= 0 AS latency FROM vendor_health_checks
       WHERE vendor = ${REDIS_VENDOR} ORDER BY id`;
  const bells = (tx: QuerySql, adminId: string, type: string) =>
    tx<{ priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${adminId} AND type = ${type} ORDER BY created_at, id`;

  test('pong, timeout and error rows; never the error text or the address', async () => {
    await rolledBack(async (tx) => {
      for (const next of ['pong', 'hang', 'refuse'] as const) {
        answer = next;
        await run(tx);
      }
      expect((await redisRows(tx)).map((row) => ({ ...row }))).toEqual([
        { ok: true, detail: 'pong', latency: true },
        { ok: false, detail: 'timeout', latency: true },
        { ok: false, detail: 'error', latency: true },
      ]);
      const [leak] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM vendor_health_checks
         WHERE vendor = ${REDIS_VENDOR} AND (detail LIKE '%ECONNREFUSED%' OR detail LIKE '%redis:%')`;
      expect(leak!.n).toBe(0);
    });
  });

  test('without a client no redis row is written; with one, a row beside the HTTP probes', async () => {
    answer = 'pong';
    await rolledBack(async (tx) => {
      const without = await run(tx, null);
      expect(without.probed).toBe(1);
      expect(await redisRows(tx)).toHaveLength(0);
      // Positive control: the same run with a client writes the redis row.
      const withClient = await run(tx);
      expect(withClient.probed).toBe(2);
      expect(await redisRows(tx)).toHaveLength(1);
    });
  });

  test('vendor.down titled redis after threshold failures, once; vendor.recovered on the first pong, once', async () => {
    await rolledBack(async (tx, adminId) => {
      answer = 'refuse';
      // threshold - 1 (the seeded 3): no notice.
      expect((await run(tx)).down).toEqual([]);
      expect((await run(tx)).down).toEqual([]);
      expect(await bells(tx, adminId, VENDOR_DOWN_TYPE)).toHaveLength(0);
      answer = 'hang';
      expect((await run(tx)).down).toEqual([REDIS_VENDOR]);
      answer = 'refuse';
      // More failures: the same outage, no second notice.
      expect((await run(tx)).down).toEqual([]);
      expect((await run(tx)).down).toEqual([]);
      const [start] = await tx<{ id: string }[]>`
        SELECT min(id)::text AS id FROM vendor_health_checks WHERE vendor = ${REDIS_VENDOR}`;
      expect((await bells(tx, adminId, VENDOR_DOWN_TYPE)).map((row) => ({ ...row }))).toEqual([
        {
          priority: 1,
          title: 'redis',
          link: '/platform/vendors',
          dedupe_key: `vendor.down:redis:${start!.id}`,
        },
      ]);
      expect(await bells(tx, adminId, VENDOR_RECOVERED_TYPE)).toHaveLength(0);

      answer = 'pong';
      expect((await run(tx)).recovered).toEqual([REDIS_VENDOR]);
      expect((await run(tx)).recovered).toEqual([]);
      expect((await bells(tx, adminId, VENDOR_RECOVERED_TYPE)).map((row) => ({ ...row }))).toEqual([
        {
          priority: 2,
          title: 'redis',
          link: '/platform/vendors',
          dedupe_key: `vendor.recovered:redis:${start!.id}`,
        },
      ]);
      expect(await bells(tx, adminId, VENDOR_DOWN_TYPE)).toHaveLength(1);
    });
  });
});
