import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0082_read_watermark.sql (MOD-08-API-05, P-0449; TRX-255): read_watermark() runs as
// its owner with pg_temp last in its search_path, and only app_api may call it (roles.sql). What it
// answers (receipts on or off, a request, a blocked pair, a stranger) is proven in
// apps/api/src/modules/messaging/chat.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0082: read_watermark()', () => {
  test('runs as its owner, pins pg_temp last, and only app_api may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'read_watermark(uuid)'::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const roles = ['app_api', 'app_admin_api', 'app_worker', 'app_queue', 'app_readonly', 'public'];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'read_watermark(uuid)', 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
      app_api: true,
      app_admin_api: false,
      app_worker: false,
      app_queue: false,
      app_readonly: false,
      public: false,
    });
  });

  test('with no member set it answers nothing', async () => {
    const rows = await owner`SELECT * FROM read_watermark(gen_random_uuid())`;
    expect([...rows]).toEqual([]);
  });
});
