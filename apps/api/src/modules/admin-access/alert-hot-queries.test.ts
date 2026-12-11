import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import {
  explain,
  planProblems,
  recordQueries,
  type PlanExpectation,
  type RecordedQuery,
} from '@1minitman/db/test-support';
import postgres from 'postgres';
import { createAlertsRepository } from './infrastructure/alerts-repository';

// EXPLAIN checks for the sign-in alert queries (MOD-01-API-09 (a); 1MM-DB-03 §8.1). The two
// failure counts run after every failed sign-in step and the "seen before" read after every
// sign-in, so each must reach its table through an index, as must both lists of alerts. The
// statement checked is the one the repository really sends, recorded from the driver and
// explained against a sized synthetic fixture (20 admins, 20,000 sign-in attempts over two
// weeks, 10,000 sessions, 4,000 alerts) loaded, analysed and rolled back in one transaction,
// read as `app_admin_api`. Needs a local PostgreSQL; away from CI it skips without one.
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
if (!ready && process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0') {
  throw new Error(
    'EXPLAIN checks cannot run in CI: ADMIN_DATABASE_URL or DATABASE_MIGRATION_URL is missing.',
  );
}

const ADMINS = 20;
const PER_ADMIN = 1000;
const FIXTURE_ADMIN = '00000000-0000-7000-8000-00000000b001';
const FIXTURE_SESSION = '00000000-0000-7000-8000-00000000b002';

class Rollback extends Error {}

describe.skipIf(!ready)('hot queries: sign-in alerts', () => {
  let admin: Database;
  let owner: postgres.Sql;
  const recorded = recordQueries();

  beforeAll(() => {
    admin = createDatabase({
      url: adminUrl ?? '',
      surface: 'admin',
      appEnv: 'local',
      max: 1,
      instrument: recorded.instrument,
    });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await admin.close();
    await owner.end({ timeout: 5 });
  });

  /** The statements a call sends that `match` picks. */
  const statementsOf = async (
    call: () => Promise<unknown>,
    match: (text: string) => boolean,
  ): Promise<RecordedQuery[]> => {
    recorded.queries.length = 0;
    await call();
    const found = recorded.queries.filter((q) => match(q.text));
    if (found.length === 0) throw new Error('the call sent no matching statement');
    return found;
  };

  const problemsWithFixture = async (
    query: RecordedQuery,
    expected: PlanExpectation,
  ): Promise<string[]> => {
    let problems: string[] | undefined;
    await owner`VACUUM (PARALLEL 0) admin_users, admin_sessions, admin_login_attempts, admin_security_alerts`;
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          SELECT CASE WHEN n = 1 THEN ${FIXTURE_ADMIN}::uuid ELSE uuid_v7() END,
                 'explain-alert-' || n || '@example.invalid', 'Explain Fixture', 'Fixture',
                 'active', 'x'
          FROM generate_series(1, ${ADMINS}) AS n`;
        // Attempts over two weeks, oldest first across admins, one in ten failed; each from a
        // network of its own admin.
        await tx`
          INSERT INTO admin_login_attempts
            (email_hash, admin_id, ip, step, success, created_at)
          SELECT sha256(convert_to(a.email, 'UTF8')), a.id,
                 ('10.' || (row_number() OVER (ORDER BY a.id)) % 250 || '.' || n % 250 || '.1')::inet,
                 'password', n % 10 <> 0, now() - n * interval '1 minute'
          FROM admin_users a, generate_series(1, ${PER_ADMIN}) AS n
          WHERE a.email LIKE 'explain-alert-%@example.invalid'
          ORDER BY n DESC, a.id`;
        await tx`
          INSERT INTO admin_sessions
            (admin_id, token_hash, mfa_verified_at, created_at, idle_expires_at, expires_at,
             ip, ip_country, revoked_at, revoke_reason)
          SELECT a.id, sha256(convert_to(a.id::text || ':alert:' || n, 'UTF8')), s.at, s.at,
                 s.at + interval '30 minutes', s.at + interval '8 hours',
                 ('10.1.' || n % 250 || '.1')::inet, 'NG',
                 s.at + interval '10 minutes', 'sign_out'
          FROM admin_users a, generate_series(1, ${PER_ADMIN / 2}) AS n,
               LATERAL (SELECT now() - n * interval '3 hours' AS at) s
          WHERE a.email LIKE 'explain-alert-%@example.invalid'
          ORDER BY n DESC, a.id`;
        await tx`
          INSERT INTO admin_security_alerts (rule, admin_id, evidence, created_at)
          SELECT 'new_network', a.id, '{}'::jsonb, now() - n * interval '1 hour'
          FROM admin_users a, generate_series(1, ${PER_ADMIN / 5}) AS n
          WHERE a.email LIKE 'explain-alert-%@example.invalid'
          ORDER BY n DESC, a.id`;
        await tx`ANALYZE admin_users, admin_sessions, admin_login_attempts, admin_security_alerts`;
        await tx`SET LOCAL ROLE app_admin_api`;
        problems = planProblems(await explain(tx, query), expected);
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    if (!problems) throw new Error('the plan was not read');
    return problems;
  };

  const caller = { ip: '10.9.9.9', userAgent: null };

  test("repeated failures count one admin's failures of the window through the partial index", async () => {
    const [query] = await statementsOf(
      () => createAlertsRepository(admin).afterFailure({ caller, adminId: FIXTURE_ADMIN }),
      (text) => text.includes('FROM admin_login_attempts') && text.includes('admin_id ='),
    );
    expect(
      await problemsWithFixture(query!, {
        uses: ['idx_admin_login_failed_recent'],
        noSeqScanOn: ['admin_login_attempts'],
      }),
    ).toEqual([]);
  });

  test("spray counts one network's failures of the window through the partial index", async () => {
    const [query] = await statementsOf(
      () => createAlertsRepository(admin).afterFailure({ caller, adminId: null }),
      (text) => text.includes('count(DISTINCT email_hash)'),
    );
    expect(
      await problemsWithFixture(query!, {
        uses: ['idx_admin_login_failed_recent'],
        noSeqScanOn: ['admin_login_attempts'],
      }),
    ).toEqual([]);
  });

  test("'seen before' reads the admin's own sessions of the look-back", async () => {
    const [query] = await statementsOf(
      () =>
        createAlertsRepository(admin).afterSignIn({
          caller: { ...caller, country: 'NG' },
          adminId: FIXTURE_ADMIN,
          sessionId: FIXTURE_SESSION,
          at: new Date(),
        }),
      (text) => text.includes('FROM admin_sessions'),
    );
    expect(
      await problemsWithFixture(query!, {
        uses: ['idx_admin_sessions_admin_created'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  test("everyone's alerts and one admin's alerts each read an index", async () => {
    const repo = createAlertsRepository(admin);
    const [all] = await statementsOf(
      () => repo.list({ limit: 25, sort: 'created_at:desc' }, {}),
      (text) => text.includes('"admin_security_alerts"'),
    );
    expect(
      await problemsWithFixture(all!, {
        uses: ['idx_admin_alerts_created'],
        noSeqScanOn: ['admin_security_alerts'],
      }),
    ).toEqual([]);
    const [one] = await statementsOf(
      () => repo.list({ limit: 25, sort: 'created_at:desc' }, { adminId: FIXTURE_ADMIN }),
      (text) => text.includes('"admin_security_alerts"'),
    );
    expect(
      await problemsWithFixture(one!, {
        uses: ['idx_admin_alerts_admin'],
        noSeqScanOn: ['admin_security_alerts'],
      }),
    ).toEqual([]);
  });
});
