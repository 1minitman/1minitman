import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0379_admin_test_send_limit.sql (P-1423, TRX-1198; GAP-MOD11-02, superseding
// GAP-MOD11-21's "no limit in v1"): the `admin.test_send` policy, per admin, 10 an hour, no lockout,
// failing closed as the caps of paid sends do; a second run keeps an edited row. Writes run as the
// owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0379_admin_test_send_limit.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0379: admin.test_send', () => {
  test('per admin, 10 in an hour, no lockout, fail closed, active', async () => {
    const [row] = await owner<
      {
        scope: string;
        max: number;
        window: number;
        lockout: number | null;
        fail_closed: boolean;
        active: boolean;
        applies_to: string;
      }[]
    >`
      SELECT scope, max_requests AS max, window_seconds AS window, lockout_seconds AS lockout,
             fail_closed, is_active AS active, applies_to
        FROM rate_limit_policies WHERE key = 'admin.test_send'`;
    expect({ ...row }).toEqual({
      scope: 'account',
      max: 10,
      window: 3600,
      lockout: null,
      fail_closed: true,
      active: true,
      applies_to:
        'POST /admin/v1/templates/{code}/test-send, PUT /admin/v1/me/test-destinations/sms, POST /admin/v1/me/test-destinations/sms/verify',
    });
  });

  test("the code SMS's words: one published en string, {code} its only variable, marked a placeholder", async () => {
    const rows = await owner<
      { locale: string; value: string; status: string; description: string }[]
    >`
      SELECT locale::text AS locale, value, status::text AS status, description FROM i18n_strings
       WHERE key = 'notifications.admin_test_code.body'`;
    expect(rows.map((row) => ({ locale: row.locale, status: row.status }))).toEqual([
      { locale: 'en', status: 'published' },
    ]);
    expect([...rows[0]!.value.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1])).toEqual(['code']);
    expect(rows[0]!.value.startsWith('[TEST] ')).toBe(true);
    expect(rows[0]!.description).toContain('PLACEHOLDER (GAP-MOD02-10)');
  });

  test('a second run keeps an edited row (ON CONFLICT DO NOTHING)', async () => {
    const kept = await owner
      .begin(async (tx) => {
        await tx`UPDATE rate_limit_policies SET max_requests = 3 WHERE key = 'admin.test_send'`;
        await tx.unsafe(MIGRATION);
        const [row] = await tx<{ max: number }[]>`
          SELECT max_requests AS max FROM rate_limit_policies WHERE key = 'admin.test_send'`;
        throw Object.assign(new Rollback(), { max: row?.max });
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return (error as Rollback & { max: number }).max;
        throw error;
      });
    expect(kept).toBe(3);
  });
});
