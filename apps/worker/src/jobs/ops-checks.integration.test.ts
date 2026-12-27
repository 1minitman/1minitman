import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import {
  checkDefaultPartitions,
  checkMfaGaps,
  DEFAULT_PARTITION_TYPE,
  MFA_GAP_TYPE,
  opsChecks,
} from './ops-checks';
import { recordingLogger } from '../platform/test-support';
import { PARTITIONED_TABLES } from './partitions-ensure';

// P-1089 (TRX-865): `ops.checks` on PostgreSQL, as app_worker. Each test runs in a transaction
// that is rolled back. The MFA check is limited to the test's own admins and the partition check
// to a temporary partitioned table of its own (or a real one in the rolled-back transaction),
// as the shared database may hold other suites' admins and rows; the bell rows counted are
// those of the test's own super admin.

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!databaseTestsReady)('ops.checks on PostgreSQL (P-1089)', () => {
  let database: Database;

  beforeAll(() => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    await database.close();
  });

  const rolledBack = async <T>(fn: (tx: QuerySql) => Promise<T>): Promise<T> => {
    try {
      await database.sql.begin(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };

  const admin = async (tx: QuerySql, label: string) => {
    const id = crypto.randomUUID();
    await tx`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`p1089-ops-${label}-${id}@example.com`}, 'Synthetic Admin', 'Tester',
              'active', 'not-a-real-hash')`;
    return id;
  };
  const factor = (tx: QuerySql, adminId: string, revoked: string | null = null) => tx`
    INSERT INTO admin_mfa_factors (admin_id, kind, label, totp_secret_enc, confirmed_at, revoked_at)
    VALUES (${adminId}, 'totp', 'synthetic', '\\x00'::bytea, now(), ${revoked}::timestamptz)`;
  const superAdmin = async (tx: QuerySql) => {
    const id = await admin(tx, 'super');
    await factor(tx, id);
    await tx`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${id}, r.id, 'global' FROM admin_roles r WHERE r.key = 'super_admin'`;
    return id;
  };
  const bell = (tx: QuerySql, adminId: string, type: string) =>
    tx<{ priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${adminId}::uuid AND type = ${type} ORDER BY created_at, dedupe_key`;

  test('security.mfa_gap: an active admin without a live factor is raised once, priority 1; one with a factor is not', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const gap = await admin(tx, 'gap');
      const covered = await admin(tx, 'covered');
      await factor(tx, covered);
      const only = { onlyAdminIds: [gap, covered] };
      const first = await checkMfaGaps(tx, only);
      const second = await checkMfaGaps(tx, only);
      return { gap, first, second, bell: [...(await bell(tx, watcher, MFA_GAP_TYPE))] };
    });
    expect(out.first.gaps).toBe(1);
    expect(out.second).toEqual({ gaps: 1, notified: 0 });
    expect(out.bell).toEqual([
      {
        priority: 1,
        title: out.gap,
        link: `/access/admins/${out.gap}`,
        dedupe_key: `${MFA_GAP_TYPE}:${out.gap}:never`,
      },
    ]);
  });

  test('security.mfa_gap: no gap, no notice; a new gap after a revoked factor is a new episode', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const someone = await admin(tx, 'someone');
      await factor(tx, someone);
      const clean = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      const cleanBell = (await bell(tx, watcher, MFA_GAP_TYPE)).length;
      // The factor is revoked: a gap. Then a new factor, revoked later: a second episode.
      await tx`UPDATE admin_mfa_factors SET revoked_at = '2026-12-01T00:00:00Z' WHERE admin_id = ${someone}`;
      const first = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      await factor(tx, someone);
      const closed = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      await tx`UPDATE admin_mfa_factors SET revoked_at = '2026-12-02T00:00:00Z'
                WHERE admin_id = ${someone} AND revoked_at IS NULL`;
      const again = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      return {
        someone,
        clean,
        cleanBell,
        first,
        closed,
        again,
        keys: (await bell(tx, watcher, MFA_GAP_TYPE)).map((r) => r.dedupe_key),
      };
    });
    expect(out.clean).toEqual({ gaps: 0, notified: 0 });
    expect(out.cleanBell).toBe(0);
    expect(out.first.gaps).toBe(1);
    expect(out.closed.gaps).toBe(0);
    expect(out.again.gaps).toBe(1);
    expect(out.keys).toEqual([
      `${MFA_GAP_TYPE}:${out.someone}:2026-12-01T00:00:00.000000Z`,
      `${MFA_GAP_TYPE}:${out.someone}:2026-12-02T00:00:00.000000Z`,
    ]);
  });

  const scratchParent = async (tx: QuerySql) => {
    await tx`CREATE TEMP TABLE t_p1089_parent (at timestamptz NOT NULL) PARTITION BY RANGE (at)`;
    await tx`CREATE TEMP TABLE t_p1089_parent_default PARTITION OF t_p1089_parent DEFAULT`;
    return 't_p1089_parent';
  };

  test('db.default_partition: an empty DEFAULT partition raises nothing; one row raises it, priority 1, once a day', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const table = await scratchParent(tx);
      const now = new Date('2026-12-27T10:00:00Z');
      const empty = await checkDefaultPartitions(tx, { tables: [table], now });
      await tx`INSERT INTO t_p1089_parent (at) VALUES ('2001-01-01T00:00:00Z')`;
      const first = await checkDefaultPartitions(tx, { tables: [table], now });
      const sameDay = await checkDefaultPartitions(tx, {
        tables: [table],
        now: new Date('2026-12-27T23:00:00Z'),
      });
      const nextDay = await checkDefaultPartitions(tx, {
        tables: [table],
        now: new Date('2026-12-28T00:05:00Z'),
      });
      return {
        empty,
        first,
        sameDay,
        nextDay,
        bell: [...(await bell(tx, watcher, DEFAULT_PARTITION_TYPE))],
      };
    });
    expect(out.empty).toEqual({ tables: [], notified: 0 });
    expect(out.first.tables).toEqual(['t_p1089_parent']);
    expect(out.sameDay.notified).toBe(0);
    expect(out.nextDay.notified).toBeGreaterThanOrEqual(1);
    expect(out.bell).toEqual([
      {
        priority: 1,
        title: 't_p1089_parent',
        link: '/platform/jobs',
        dedupe_key: `${DEFAULT_PARTITION_TYPE}:t_p1089_parent:2026-12-27`,
      },
      {
        priority: 1,
        title: 't_p1089_parent',
        link: '/platform/jobs',
        dedupe_key: `${DEFAULT_PARTITION_TYPE}:t_p1089_parent:2026-12-28`,
      },
    ]);
  });

  test('db.default_partition on a real table: a 2001 rollup lands in api_request_rollups_default and is raised', async () => {
    const out = await rolledBack(async (tx) => {
      await superAdmin(tx);
      await tx`
        INSERT INTO api_request_rollups (bucket_start, route_key, method, status_class, requests)
        VALUES ('2001-01-01T00:00:00Z', '/v1/p1089/default', 'GET', 2, 1)`;
      return checkDefaultPartitions(tx, { tables: ['api_request_rollups'] });
    });
    expect(out.tables).toEqual(['api_request_rollups']);
    // Every table the check reads by default has a DEFAULT partition.
    const missing = await database.sql<{ table: string }[]>`
      SELECT t AS table FROM unnest(${[...PARTITIONED_TABLES]}::text[]) AS t
       WHERE to_regclass(t || '_default') IS NULL`;
    expect([...missing]).toEqual([]);
  });

  test('the ops.checks job runs both checks and logs what it found (the handler)', async () => {
    const lines = await rolledBack(async (tx) => {
      // Positive control: one MFA gap of the test's own, so the run finds at least one row.
      const gapless = await admin(tx, 'handler');
      await tx`UPDATE admin_users SET status = 'active' WHERE id = ${gapless}`;
      const logger = recordingLogger();
      await opsChecks.handle({}, { database: { sql: tx } as unknown as Database, logger });
      return logger.lines;
    });
    const line = lines.find(
      (l) => l.message === 'ops checks found rows' || l.message === 'ops checks clean',
    );
    // The admin with no factor is a gap, so the run found rows and says how many.
    expect(line?.message).toBe('ops checks found rows');
    const fields = line?.fields ?? {};
    expect(typeof fields.mfaGaps).toBe('number');
    expect(Number(fields.mfaGaps) >= 1).toBe(true);
    expect(Array.isArray(fields.defaultPartitions)).toBe(true);
  });
});
