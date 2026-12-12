import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, type TestTemplateCode } from './test-env';

// Proves migration 0033_notifications_schema_gaps.sql (MOD-11-DB-01b; TRX-081; GAP-MOD11-01, -02,
// -08, -63, -64) on a real database: every seeded template's throttle, the throttle check, the
// admin test destinations (admin login only, gone with the admin), the newsletter re-send key and
// the newsletter purge cron. Every row written here is synthetic and removed again or rolled back.
const urls = { api: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const admin = connect(urls.admin);
const madeAdmins: string[] = [];
/** The template the throttle checks add, rolled back: a test code no other suite uses. */
const CODE: TestTemplateCode = 'N80';

type Tx = postgres.TransactionSql;
/** Runs `run` in a transaction that is always rolled back; assertion failures still surface. */
const rolledBack = async (sql: postgres.Sql, run: (tx: Tx) => Promise<void>) => {
  const rollback = new Error('rollback');
  await sql
    .begin(async (tx) => {
      await run(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
};
/** The SQLSTATE the work fails with, or null when it succeeds. */
const refused = (work: PromiseLike<unknown>) =>
  Promise.resolve(work).then(
    () => null,
    (reason: unknown) => (reason as { code?: string }).code,
  );

const newAdmin = async () => {
  const [row] = await admin<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
    VALUES (${`sc0033.${randomUUID()}@1minit.com`}, 'Synthetic Admin', 'sc0033', 'active',
            'synthetic-not-a-real-hash', now())
    RETURNING id`;
  madeAdmins.push(row!.id);
  return row!.id;
};

afterAll(async () => {
  if (ready && madeAdmins.length)
    await admin`DELETE FROM admin_users WHERE id = ANY(${madeAdmins})`;
  await Promise.all([api.end(), admin.end()]);
});

describe.skipIf(!ready)('change set 0033: MOD-11 schema gaps', () => {
  test('every seeded template has the throttle its label names (GAP-MOD11-01)', async () => {
    // The coordinator's mapping, 10 Dec 2026. Codes not listed are `instant`.
    const expected: Record<string, object> = {
      N01: { kind: 'batch', window_seconds: 3600 },
      N02: { kind: 'batch', window_seconds: 3600 },
      N06: { kind: 'collapse', by: 'chat' },
      N08: { kind: 'once', by: 'event' },
      N09: { kind: 'once', by: 'turn' },
      N10: { kind: 'daily', local_time: '18:00' },
      N11: { kind: 'once' },
      N12: { kind: 'once' },
      N13: { kind: 'schedule', days: [0, 1] },
      N15: { kind: 'schedule', days: [1, 4, 6] },
      N16: { kind: 'once' },
      N17: { kind: 'once' },
      N20: { kind: 'schedule', days: [0, 7] },
      N21: { kind: 'once' },
      N22: { kind: 'once', by: 'report_class' },
      N26: { kind: 'once', by: 'period' },
      N29: { kind: 'once' },
      N30: { kind: 'collapse', by: 'ticket' },
      N34: { kind: 'daily' },
      N35: { kind: 'once' },
      N36: { kind: 'once' },
      W01: { kind: 'once', by: 'address', window_seconds: 86_400 },
      W02: { kind: 'once', by: 'entry' },
      W03: { kind: 'once', by: 'address', window_seconds: 86_400 },
      W08: { kind: 'once' },
    };
    const rows = await admin<{ code: string; throttle: object }[]>`
      SELECT code, throttle FROM notification_templates
       WHERE code ~ '^(N(0[1-9]|[1-3][0-9])|W0[1-8])$' ORDER BY code`;
    expect(rows.length).toBe(47);
    for (const row of rows) {
      expect([row.code, row.throttle]).toEqual([
        row.code,
        expected[row.code] ?? { kind: 'instant' },
      ]);
    }
  });

  test('a new template is instant; a throttle must be an object of a known kind', async () => {
    await rolledBack(admin, async (tx) => {
      const [row] = await tx<{ throttle: object }[]>`
        INSERT INTO notification_templates (code, category_key, channels, trigger_desc, title_key,
                                            body_key, deep_link, throttle_rule)
        VALUES (${CODE}, 'account', '{email}', 'sc0033', 'n39.title', 'n39.body', 'none', 'instant')
        RETURNING throttle`;
      expect(row!.throttle).toEqual({ kind: 'instant' });
      await tx`SAVEPOINT s`;
      // tx.json sends the value itself; a string parameter cast to jsonb would arrive as a JSON
      // string and fail the object test whatever it held.
      const bad: unknown[] = [[], 'once', { kind: 'hourly' }, {}, { kind: null }];
      for (const value of bad) {
        expect(
          await refused(
            tx`UPDATE notification_templates SET throttle = ${tx.json(value as postgres.JSONValue)}
                WHERE code = ${CODE}`,
          ),
        ).toBe('23514');
        await tx`ROLLBACK TO SAVEPOINT s`;
      }
    });
  });

  test('test destinations: push and SMS only, admin login only, gone with the admin (GAP-MOD11-02)', async () => {
    const adminId = await newAdmin();
    const sealed = Buffer.from('synthetic-sealed-value');
    await admin`INSERT INTO admin_test_destinations (admin_id, channel, destination_enc)
                VALUES (${adminId}, 'push', ${sealed}), (${adminId}, 'sms', ${sealed})`;
    expect(
      await refused(
        admin`INSERT INTO admin_test_destinations (admin_id, channel, destination_enc)
              VALUES (${adminId}, 'email', ${sealed})`,
      ),
    ).toBe('23514');
    expect(
      await refused(
        admin`INSERT INTO admin_test_destinations (admin_id, channel, destination_enc)
              VALUES (${adminId}, 'push', ${sealed})`,
      ),
    ).toBe('23505');
    expect(await refused(api`SELECT 1 FROM admin_test_destinations LIMIT 1`)).toBe('42501');

    await admin`DELETE FROM admin_users WHERE id = ${adminId}`;
    const [left] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_test_destinations WHERE admin_id = ${adminId}`;
    expect(left!.n).toBe(0);
  });

  test('newsletter.confirm_resend_hours is 24, not public (GAP-MOD11-08)', async () => {
    const [row] = await admin<
      { value: number; value_type: string; is_public: boolean; min: number; max: number | null }[]
    >`
      SELECT value, value_type, is_public, min_value::int AS min, max_value::int AS max
        FROM remote_config WHERE key = 'newsletter.confirm_resend_hours'`;
    expect(row).toEqual({ value: 24, value_type: 'int', is_public: false, min: 1, max: null });
    // TRX-101: the retry keys stay with the owner and are not seeded.
    const [retry] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM remote_config
       WHERE key IN ('notifications.max_attempts', 'notifications.retry_backoff_seconds')`;
    expect(retry!.n).toBe(0);
  });

  test('newsletter.purge runs at 03:30 every night (GAP-MOD11-64)', async () => {
    const [row] = await admin<{ cron: string | null }[]>`
      SELECT cron FROM worker_jobs WHERE name = 'newsletter.purge'`;
    expect(row!.cron).toBe('30 3 * * *');
  });
});
