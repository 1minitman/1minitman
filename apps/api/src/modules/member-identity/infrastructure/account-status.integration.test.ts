import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { postgresAccountStatus } from './account-status';

// GAP-MOD03-62, GAP-MOD03-63 on the local PostgreSQL: the member guard's status read, as the
// member API login (app_api). Rows are synthetic, unique per run and removed afterwards.
const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('account status read (GAP-MOD03-63)', () => {
  let database: Database;
  let admin: Database;
  const ids: string[] = [];

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 });
  });

  afterAll(async () => {
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(async () => {
      for (const id of ids) await admin.db.execute(sql`DELETE FROM users WHERE id = ${id}::uuid`);
    }, adminUrl);
    await Promise.all([database.close(), admin.close()]);
  });

  const member = async (status: string, deleted = false) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`status.${run}.${ids.length}@example.test`}, 'Synthetic', 'onboarding', 3)
      RETURNING id::text AS id`);
    const id = row!.id;
    ids.push(id);
    await admin.db.execute(sql`
      UPDATE users SET status = ${status}::account_status_t,
                       deletion_scheduled_for = ${
                         status === 'deletion_pending' ? sql`now() + interval '30 days'` : sql`NULL`
                       },
                       deleted_at = ${deleted ? sql`now()` : sql`NULL`}
       WHERE id = ${id}::uuid`);
    return id;
  };

  test('reads each status as the member API login, with no cache', async () => {
    const reader = postgresAccountStatus(database);
    for (const status of ['onboarding', 'active', 'suspended', 'deletion_pending'] as const) {
      expect(await reader.statusOf(await member(status))).toBe(status);
    }
    const changing = await member('active');
    expect(await reader.statusOf(changing)).toBe('active');
    await admin.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${changing}::uuid`);
    expect(await reader.statusOf(changing)).toBe('banned');
  });

  test('a soft-deleted row is deleted; an unknown id is null', async () => {
    const reader = postgresAccountStatus(database);
    expect(await reader.statusOf(await member('deletion_pending', true))).toBe('deleted');
    expect(await reader.statusOf('01900000-0000-7000-8000-00000000dead')).toBeNull();
  });
});
