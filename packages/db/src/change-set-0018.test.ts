import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, TEST_JOB_PREFIX, withSharedTablesLock } from './test-env';

// Proves migration 0018_member_identity_onboarding.sql (MOD-03-DB-01; TRX-067, TRX-131) on a real
// database: `pnpm services:up && pnpm db:migrate && pnpm db:roles`. Every row written here is
// synthetic and rolled back.
const urls = { admin: process.env.ADMIN_DATABASE_URL };
const ready = databaseReady(urls);
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await admin.end();
});

type Tx = postgres.TransactionSql;

/** Runs `run` in a transaction that is always rolled back; assertion failures still surface. */
const rolledBack = async (run: (tx: Tx) => Promise<void>) => {
  const rollback = new Error('rollback');
  await admin
    .begin(async (tx) => {
      await run(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
};

/** The statement must fail with this SQLSTATE and name this constraint. */
const refused = async (query: PromiseLike<unknown>, code: string, constraint: string) => {
  const error = await Promise.resolve(query).then(
    () => null,
    (reason: unknown) => reason as { code?: string; constraint_name?: string },
  );
  expect(error?.code).toBe(code);
  expect(error?.constraint_name).toBe(constraint);
};

const email = () => `t-${randomUUID().slice(0, 12)}@example.test`;

const insertUser = (
  tx: Tx,
  fields: { firstName: string | null; status?: string; step: number; draft?: unknown },
) => tx`
  INSERT INTO users (email, first_name, status, onboarding_step, onboarding_draft)
  VALUES (${email()}, ${fields.firstName}, ${fields.status ?? 'onboarding'}::account_status_t,
          ${fields.step}, ${fields.draft === undefined ? null : tx.json(fields.draft as postgres.JSONValue)})
  RETURNING id`;

describe.skipIf(!ready)('migration 0018: member identity', () => {
  test('the name may be empty in onboarding up to step 3, the step a provider sign-up enters at', async () => {
    await rolledBack(async (tx) => {
      for (const step of [1, 2, 3]) {
        expect(await insertUser(tx, { firstName: null, step })).toHaveLength(1);
      }
      expect(await insertUser(tx, { firstName: 'Ada', step: 7 })).toHaveLength(1);
    });
  });

  test('past step 3, or once the account is not in onboarding, the name is required', async () => {
    await rolledBack(async (tx) => {
      await tx`SAVEPOINT s`;
      await refused(
        insertUser(tx, { firstName: null, step: 4 }),
        '23514',
        'ck_users_name_onboarding',
      );
      await tx`ROLLBACK TO SAVEPOINT s`;
      await refused(
        insertUser(tx, { firstName: null, status: 'active', step: 3 }),
        '23514',
        'ck_users_name_onboarding',
      );
      await tx`ROLLBACK TO SAVEPOINT s`;
      // A row that reached step 4 without a name cannot be moved on.
      const [row] = await insertUser(tx, { firstName: null, step: 3 });
      await refused(
        tx`UPDATE users SET onboarding_step = 4 WHERE id = ${row!.id}`,
        '23514',
        'ck_users_name_onboarding',
      );
      await tx`ROLLBACK TO SAVEPOINT s`;
      // The length rule still holds for a name that is given.
      const error = await insertUser(tx, { firstName: '', step: 7 }).then(
        () => null,
        (reason: unknown) => reason as { code?: string },
      );
      expect(error?.code).toBe('23514');
    });
  });

  test('the onboarding draft is a JSON object or nothing', async () => {
    await rolledBack(async (tx) => {
      const [row] = await insertUser(tx, {
        firstName: null,
        step: 3,
        draft: { gender: 'woman', intention: 'serious' },
      });
      const [read] = await tx<{ draft: unknown }[]>`
        SELECT onboarding_draft AS draft FROM users WHERE id = ${row!.id}`;
      expect(read!.draft).toEqual({ gender: 'woman', intention: 'serious' });
      await tx`SAVEPOINT s`;
      const error = await insertUser(tx, { firstName: 'Ada', step: 5, draft: ['woman'] }).then(
        () => null,
        (reason: unknown) => reason as { code?: string },
      );
      expect(error?.code).toBe('23514');
    });
  });

  test('the two jobs: expiry hourly at :25 and active; purge daily at 03:45, destructive, never on demand, on', async () => {
    const jobs = await admin<
      {
        name: string;
        cron: string;
        run_now_allowed: boolean;
        is_destructive: boolean;
        is_active: boolean;
      }[]
    >`SELECT name, cron, run_now_allowed, is_destructive, is_active FROM worker_jobs
       WHERE name IN ('auth.device_challenges.expire', 'auth.onboarding.purge') ORDER BY name`;
    expect([...jobs]).toEqual([
      {
        name: 'auth.device_challenges.expire',
        cron: '25 * * * *',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
      },
      {
        name: 'auth.onboarding.purge',
        cron: '45 3 * * *',
        run_now_allowed: false,
        is_destructive: true,
        is_active: true,
      },
    ]);
    // No other job shares either slot.
    const [shared] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM worker_jobs
       WHERE cron IN ('25 * * * *', '45 3 * * *')
         AND name NOT IN ('auth.device_challenges.expire', 'auth.onboarding.purge')
         AND NOT starts_with(name, ${TEST_JOB_PREFIX})`;
    expect(shared!.n).toBe(0);
  });

  test('both scans have their partial index', async () => {
    const rows = await admin<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
       WHERE indexname IN ('idx_ndc_pending', 'idx_users_onboarding_created') ORDER BY indexname`;
    expect(rows.map((row) => row.indexname)).toEqual([
      'idx_ndc_pending',
      'idx_users_onboarding_created',
    ]);
    expect(rows[0]!.indexdef).toMatch(
      /\(otp_challenge_id\) WHERE \(\(answer = 'pending'.*confirmed_at IS NULL/,
    );
    expect(rows[1]!.indexdef).toMatch(/\(created_at\) WHERE \(status = 'onboarding'/);
  });

  test("the policy copies are gone; the owner's session lifetime and purge age are seeded (TRX-101)", async () => {
    const gone = await admin<{ key: string }[]>`
      SELECT key FROM remote_config
       WHERE key IN ('login.max_wrong_passwords', 'login.lockout_minutes', 'otp.max_sends_per_hour')`;
    expect([...gone]).toEqual([]);
    // The worker's purge suite sets auth.onboarding_purge_days for a while, holding the shared
    // lock until it has put the seeded value back: read under the lock (and wait for it).
    const seeded = await withSharedTablesLock(
      () => admin<
        {
          key: string;
          value: unknown;
          value_type: string;
          unit: string;
          group_key: string;
          is_public: boolean;
          min_value: string | null;
          max_value: string | null;
        }[]
      >`SELECT key, value, value_type, unit, group_key, is_public, min_value, max_value FROM remote_config
       WHERE key IN ('auth.session_absolute_days', 'auth.onboarding_purge_days') ORDER BY key`,
      urls.admin,
    );
    expect([...seeded]).toEqual([
      {
        key: 'auth.onboarding_purge_days',
        value: 30,
        value_type: 'int',
        unit: 'days',
        group_key: 'auth',
        is_public: false,
        // The purge deletes people: bounded so no edit purges a sign-up in progress.
        min_value: '7',
        max_value: '365',
      },
      {
        key: 'auth.session_absolute_days',
        value: 90,
        value_type: 'int',
        unit: 'days',
        group_key: 'auth',
        is_public: false,
        min_value: null,
        max_value: null,
      },
    ]);
    // The wait for the lock can outlast the default 5 s while a worker suite holds it.
  }, 120_000);

  test("the module's keys carry their group and unit (TRX-052)", async () => {
    const rows = await admin<{ key: string; group_key: string; unit: string }[]>`
      SELECT key, group_key, unit FROM remote_config
       WHERE key IN ('auth.age_gate_block_days', 'auth.password_min_length', 'otp.ttl_minutes',
                     'otp.resend_seconds', 'nickname.change_cooldown_days', 'nickname.hold_days')
       ORDER BY key`;
    expect([...rows]).toEqual([
      { key: 'auth.age_gate_block_days', group_key: 'auth', unit: 'days' },
      { key: 'auth.password_min_length', group_key: 'auth', unit: 'characters' },
      { key: 'nickname.change_cooldown_days', group_key: 'nickname', unit: 'days' },
      { key: 'nickname.hold_days', group_key: 'nickname', unit: 'days' },
      { key: 'otp.resend_seconds', group_key: 'otp', unit: 'seconds' },
      { key: 'otp.ttl_minutes', group_key: 'otp', unit: 'minutes' },
    ]);
  });
});
