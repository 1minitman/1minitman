import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0095_remote_config_grants.sql (MOD-00-DB-followup-remote-config-grant, P-0476;
// TRX-271, GAP-DB05-08) and the matching lines of roles.sql on a real database: each app login
// holds exactly the remote_config columns it uses, no login but the owner adds or removes a key,
// and the admin login still changes and locks a value. Every write is rolled back.
const urls = {
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const admin = connect(urls.admin);
const worker = connect(urls.worker);
const owner = connect(urls.migration);

afterAll(async () => {
  await Promise.all([api.end(), admin.end(), worker.end(), owner.end()]);
});

type Tx = postgres.TransactionSql;
class Rollback extends Error {}
/** One transaction of `sql`, always rolled back. */
const rolledBack = async <T>(sql: postgres.Sql, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await sql
    .begin(async (tx) => {
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** 'ok', or the SQLSTATE the statement was refused with; in a savepoint, so the tx goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const COLUMNS = [
  'key',
  'value',
  'value_type',
  'description',
  'is_public',
  'source_ref',
  'version',
  'approval_id',
  'updated_by',
  'updated_at',
  'permission_key',
  'min_value',
  'max_value',
  'unit',
  'group_key',
];
const KEY = 'intro.seconds';

describe.skipIf(!ready)('migration 0095: remote_config grants per login', () => {
  test('each login holds exactly the columns it uses', async () => {
    const rows = await owner<{ role: string; privilege: string; columns: string[] }[]>`
      SELECT r.role, p.privilege,
             array_agg(c ORDER BY c) FILTER (
               WHERE has_column_privilege(r.role, 'remote_config', c, p.privilege)) AS columns
        FROM unnest(ARRAY['app_api', 'app_worker', 'app_admin_api']) AS r(role)
        CROSS JOIN unnest(ARRAY['SELECT', 'UPDATE', 'INSERT']) AS p(privilege)
        CROSS JOIN unnest(${COLUMNS}::text[]) AS c
       GROUP BY r.role, p.privilege
       ORDER BY r.role, p.privilege`;
    const held = Object.fromEntries(
      rows.map((row) => [`${row.role} ${row.privilege}`, row.columns ?? []]),
    );
    expect(held).toEqual({
      'app_admin_api INSERT': [],
      'app_admin_api SELECT': [...COLUMNS].sort(),
      'app_admin_api UPDATE': ['approval_id', 'updated_by', 'value', 'version'],
      'app_api INSERT': [],
      'app_api SELECT': ['is_public', 'key', 'value', 'value_type'],
      'app_api UPDATE': [],
      'app_worker INSERT': [],
      'app_worker SELECT': ['key', 'value'],
      'app_worker UPDATE': [],
    });
    const [table] = await owner<{ deletes: boolean[]; truncates: boolean[] }[]>`
      SELECT array_agg(has_table_privilege(role, 'remote_config', 'DELETE')) AS deletes,
             array_agg(has_table_privilege(role, 'remote_config', 'TRUNCATE')) AS truncates
        FROM unnest(ARRAY['app_api', 'app_worker', 'app_admin_api']) AS role`;
    expect(table).toEqual({ deletes: [false, false, false], truncates: [false, false, false] });
  });

  test('the member API reads what it uses and writes nothing', async () => {
    const seen = await rolledBack(api, async (tx) => ({
      read: await attempt(
        tx,
        (i) => i`SELECT key, value, value_type, is_public FROM remote_config WHERE key = ${KEY}`,
      ),
      bounds: await attempt(tx, (i) => i`SELECT min_value FROM remote_config WHERE key = ${KEY}`),
      update: await attempt(
        tx,
        (i) => i`UPDATE remote_config SET value = '61'::jsonb WHERE key = ${KEY}`,
      ),
      insert: await attempt(
        tx,
        (i) => i`
          INSERT INTO remote_config (key, value, value_type, description)
          VALUES ('test.p0476_api', '1'::jsonb, 'int', 'refused')`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM remote_config WHERE key = ${KEY}`),
      lock: await attempt(
        tx,
        (i) => i`SELECT key FROM remote_config WHERE key = ${KEY} FOR UPDATE`,
      ),
    }));
    expect(seen).toEqual({
      read: 'ok',
      bounds: '42501',
      update: '42501',
      insert: '42501',
      remove: '42501',
      lock: '42501',
    });
  });

  test('the worker reads key and value and writes nothing', async () => {
    const seen = await rolledBack(worker, async (tx) => ({
      read: await attempt(tx, (i) => i`SELECT key, value FROM remote_config WHERE key = ${KEY}`),
      type: await attempt(tx, (i) => i`SELECT value_type FROM remote_config WHERE key = ${KEY}`),
      update: await attempt(
        tx,
        (i) => i`UPDATE remote_config SET value = '61'::jsonb WHERE key = ${KEY}`,
      ),
      insert: await attempt(
        tx,
        (i) => i`
          INSERT INTO remote_config (key, value, value_type, description)
          VALUES ('test.p0476_worker', '1'::jsonb, 'int', 'refused')`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM remote_config WHERE key = ${KEY}`),
    }));
    expect(seen).toEqual({
      read: 'ok',
      type: '42501',
      update: '42501',
      insert: '42501',
      remove: '42501',
    });
  });

  test('the admin API locks and changes a value, and never adds, removes or re-governs a key', async () => {
    const seen = await rolledBack(admin, async (tx) => ({
      lock: await attempt(tx, (i) => i`SELECT * FROM remote_config WHERE key = ${KEY} FOR UPDATE`),
      change: await attempt(
        tx,
        (i) => i`
          UPDATE remote_config SET value = '61'::jsonb, version = version + 1, updated_by = NULL,
                                   approval_id = NULL
           WHERE key = ${KEY}`,
      ),
      changed: (
        await tx<{ value: number }[]>`SELECT value FROM remote_config WHERE key = ${KEY}`
      )[0]?.value,
      permission: await attempt(
        tx,
        (i) => i`UPDATE remote_config SET permission_key = 'config.remote' WHERE key = ${KEY}`,
      ),
      bounds: await attempt(
        tx,
        (i) => i`UPDATE remote_config SET max_value = 600 WHERE key = ${KEY}`,
      ),
      visibility: await attempt(
        tx,
        (i) => i`UPDATE remote_config SET is_public = NOT is_public WHERE key = ${KEY}`,
      ),
      insert: await attempt(
        tx,
        (i) => i`
          INSERT INTO remote_config (key, value, value_type, description)
          VALUES ('test.p0476_admin', '1'::jsonb, 'int', 'refused')`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM remote_config WHERE key = ${KEY}`),
    }));
    expect(seen).toEqual({
      lock: 'ok',
      change: 'ok',
      changed: 61,
      permission: '42501',
      bounds: '42501',
      visibility: '42501',
      insert: '42501',
      remove: '42501',
    });
    const [after] = await owner<{ value: number }[]>`
      SELECT value FROM remote_config WHERE key = ${KEY}`;
    expect(after?.value).not.toBe(61);
  });

  test('running the file a second time grants nothing more', async () => {
    const file = Bun.file(new URL('../migrations/0095_remote_config_grants.sql', import.meta.url));
    // Every grant on the table and its columns, as sorted "grantee privilege column" rows.
    const grants = (sql: postgres.Sql | Tx) => sql<{ grant: string }[]>`
      SELECT g.grantee || ' ' || g.privilege_type || ' ' || g.col AS grant
        FROM (SELECT grantee, privilege_type, '*' AS col FROM information_schema.role_table_grants
               WHERE table_name = 'remote_config'
              UNION ALL
              SELECT grantee, privilege_type, column_name FROM information_schema.column_privileges
               WHERE table_name = 'remote_config') g
       ORDER BY 1`;
    const before = (await grants(owner)).map((row) => row.grant);
    const after = await rolledBack(owner, async (tx) => {
      await tx.unsafe(await file.text());
      return (await grants(tx)).map((row) => row.grant);
    });
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });
});
