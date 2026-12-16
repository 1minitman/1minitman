import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { notifySuperAdmins } from './super-admins';
import { databaseTestsReady, workerUrl } from './test-database';

// GAP-MOD02-39 (P-0328): the worker tells the super admins through `superAdminRecipientsSql`,
// the SQL template `packages/db` runs for the API, nested in its INSERT on postgres.js. This pins the
// same rule on this driver: a live global grant counts (a time-bound one until it expires); an
// expired, revoked, scoped or break-glass grant and a suspended admin do not. The break-glass
// account itself (one per database) is pinned in `packages/db/src/break-glass.test.ts`. Every
// row is made in one transaction that is rolled back.

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!databaseTestsReady)('notifySuperAdmins on postgres.js (GAP-MOD02-39)', () => {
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

  const seed = async (tx: QuerySql) => {
    const admin = async (name: string, status = 'active') => {
      const id = crypto.randomUUID();
      await tx`
        INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
        VALUES (${id}, ${`wrk-sa-${name}-${id}@example.com`}, 'Test Admin', ${name}, ${status},
                'not-a-real-hash')`;
      return id;
    };
    const grant = (
      id: string,
      g: { scope?: string; breakGlass?: boolean; from?: number; until?: number; revoked?: boolean },
    ) => {
      const hours = (h: number | undefined) =>
        h === undefined ? null : new Date(Date.now() + h * 3_600_000).toISOString();
      return tx`
        INSERT INTO admin_user_roles
          (admin_id, role_id, scope_kind, scope_value, is_break_glass, granted_at, expires_at,
           revoked_at)
        SELECT ${id}, r.id, ${g.scope ?? 'global'}, ${g.scope ? 'NG' : null},
               ${g.breakGlass ?? false}, coalesce(${hours(g.from)}::timestamptz, now()),
               ${hours(g.until)}::timestamptz, ${g.revoked ? new Date().toISOString() : null}::timestamptz
          FROM admin_roles r WHERE r.key = 'super_admin'`;
    };
    const told = { standing: await admin('standing'), timed: await admin('timed') };
    await grant(told.standing, {});
    await grant(told.timed, { until: 24 });
    const left = {
      expired: await admin('expired'),
      revoked: await admin('revoked'),
      scoped: await admin('scoped'),
      breakGlassGrant: await admin('bg-grant'),
      suspended: await admin('suspended', 'suspended'),
    };
    await grant(left.expired, { from: -2, until: -1 });
    await grant(left.revoked, { revoked: true });
    await grant(left.scoped, { scope: 'country' });
    await grant(left.breakGlassGrant, { breakGlass: true, from: -1, until: 1 });
    await grant(left.suspended, {});
    return { told, left };
  };

  test('one row per super admin the shared SQL names; a second call with the key writes none', async () => {
    const dedupeKey = `p0328:${crypto.randomUUID()}`;
    const note = {
      type: 'test.super_admins',
      title: 'test.p0328',
      link: '/system/jobs',
      dedupeKey,
    };
    const result = await rolledBack(async (tx) => {
      const ids = await seed(tx);
      const first = await notifySuperAdmins(tx, note);
      const second = await notifySuperAdmins(tx, note);
      const rows = await tx<{ admin_id: string; priority: number }[]>`
        SELECT admin_id::text AS admin_id, priority FROM admin_notifications
         WHERE dedupe_key = ${dedupeKey}`;
      return { ...ids, first, second, rows };
    });
    const notified = result.rows.map((row) => row.admin_id);
    for (const id of Object.values(result.told)) expect(notified).toContain(id);
    for (const id of Object.values(result.left)) expect(notified).not.toContain(id);
    // Super admins already in the database are told too; each admin once.
    expect(new Set(notified).size).toBe(notified.length);
    expect(result.first).toBe(notified.length);
    expect(result.second).toBe(0);
    expect(result.rows.every((row) => row.priority === 1)).toBe(true);
  });
});
