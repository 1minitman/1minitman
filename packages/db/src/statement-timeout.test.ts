import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// P-1144 (TRX-918): roles/login-limits.sql sets a statement limit on each login of the member API
// (5 s), admin API (15 s) and worker (120 s) groups, for one database only; the migration login has
// none, so migrations are never cut short. Each login then reports it as its session default.
// A per-database role setting is not copied when a database is made from another (CI's tests run on
// such a copy), so the test applies the file itself, as `db:roles` does, to the database it is on.
const urls = {
  member: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migrator: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);

const sessionDefault = async (url: string | undefined) => {
  const sql = postgres(url ?? '', { max: 1, onnotice: () => {} });
  try {
    const [row] = await sql<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`;
    return row?.v;
  } finally {
    await sql.end({ timeout: 5 });
  }
};

describe.skipIf(!ready)('statement limits per login (P-1144)', () => {
  beforeAll(async () => {
    // The migration login, on the database the member login uses (the two URLs may name different
    // databases when the tests run on a copy).
    const target = new URL(urls.migrator ?? '');
    target.pathname = new URL(urls.member ?? '').pathname;
    const owner = postgres(target.toString(), { max: 1, onnotice: () => {} });
    try {
      const file = join(import.meta.dir, '..', 'roles', 'login-limits.sql');
      await owner.unsafe(readFileSync(file, 'utf8')).simple();
    } finally {
      await owner.end({ timeout: 5 });
    }
  });

  test('member, admin and worker logins carry their limit; the migration login has none', async () => {
    expect(await sessionDefault(urls.member)).toBe('5s');
    expect(await sessionDefault(urls.admin)).toBe('15s');
    expect(await sessionDefault(urls.worker)).toBe('2min');
    // Control and the migration rule: the schema owner's login is unlimited ('0').
    const migrator = new URL(urls.migrator ?? '');
    migrator.pathname = new URL(urls.member ?? '').pathname;
    expect(await sessionDefault(migrator.toString())).toBe('0');
  });

  test('the setting is scoped to this database, not set cluster-wide on the login', async () => {
    const target = new URL(urls.migrator ?? '');
    target.pathname = new URL(urls.member ?? '').pathname;
    const sql = postgres(target.toString(), { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<{ db: string | null; setting: string }[]>`
        SELECT d.datname AS db, unnest(s.setconfig) AS setting
          FROM pg_db_role_setting s
          JOIN pg_roles r ON r.oid = s.setrole
          LEFT JOIN pg_database d ON d.oid = s.setdatabase
          JOIN pg_auth_members m ON m.member = r.oid
          JOIN pg_roles g ON g.oid = m.roleid AND g.rolname IN ('app_api', 'app_admin_api', 'app_worker')
         WHERE r.rolcanlogin`;
      const limits = rows.filter((row) => row.setting.startsWith('statement_timeout='));
      expect(limits.length).toBeGreaterThan(0);
      // Every limit names a database: none is set for every database of the cluster.
      expect(limits.every((row) => row.db !== null)).toBe(true);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
