import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { checkVendors, VENDOR_FAILOVER_TYPE, type Fetch } from './vendor-health';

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
        await tx`DELETE FROM vendor_health_checks WHERE vendor IN ('termii', 'whatsapp')`;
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
  const bell = (tx: QuerySql, adminId: string) =>
    tx<{ type: string; priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT type, priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${adminId} ORDER BY created_at, id`;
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
      expect(await run(tx)).toEqual({ probed: 2, failed: 2, changed: null, notified: 0 });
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
      });
      const [count] = await tx<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM vendor_health_checks WHERE vendor IN ('termii', 'whatsapp')`;
      expect(count!.n).toBe(0);
    });
  });
});
