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
import type { AdminCheckInput } from '../../platform/auth/admin';
import { createPipelinePorts } from './infrastructure/pipeline-ports';
import { createSessionRepository } from './infrastructure/session-repository';
import { createAdminSessionStore } from './infrastructure/session-store';

// EXPLAIN checks for the admin session lookups (MOD-00-OPS-05; 1MM-DB-03 §8.1, 1MM-DB-04 §12).
// Every request to /admin/v1 runs these two queries, so each must reach `admin_sessions` through
// an index. The statement checked is the one the repository function really sends: it is
// recorded from the driver, then explained against a sized synthetic fixture (20 admins, 10,000
// sessions, most of them ended, and 10,000 sign-in attempts) that is loaded, analysed and rolled back in one transaction. The plan is read as
// `app_admin_api`, the role these queries run as. Needs a local PostgreSQL
// (`pnpm services:up && pnpm db:migrate && pnpm db:roles`); away from CI it skips without one.
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
if (!ready && process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0') {
  throw new Error(
    'EXPLAIN checks cannot run in CI: ADMIN_DATABASE_URL or DATABASE_MIGRATION_URL is missing.',
  );
}

const ADMINS = 20;
const SESSIONS_PER_ADMIN = 500;
/**
 * How many of an admin's fixture sessions are still live; the rest are ended. A session lasts at
 * most eight hours and its row is kept, so in the real table nearly every row is an ended one.
 * A fixture of live sessions only made the partial index on live sessions as large as a full one.
 *
 * The ended ones are spread over about ten days, and every second one ended by time: its
 * `revoked_at` is empty, as the application leaves it (GAP-MOD01-25). So half the table is "not
 * revoked", which is what a table that has lived a while looks like, and a live query that only
 * said "not revoked" would be planned as a read of the whole table.
 *
 * The rows are inserted oldest first, across admins, as a real table fills: sessions of one time
 * sit together on disk and one admin's are scattered. Without the `ORDER BY` the order was the
 * planner's choice for the insert, and it differed between machines: where it laid the rows down
 * admin by admin, one admin's never-revoked rows sat on a few pages, the partial index on live
 * sessions looked as cheap as the bounded one, and three checks failed (CI, review of #125).
 */
const LIVE_PER_ADMIN = 5;
/**
 * The principal the checks explain with: one admin of the fixture and one of its sessions, under
 * fixed ids. A plan depends on how many rows the planner expects for the values it is given. An
 * admin id that is in no row (the earlier `NOBODY`) is expected to match one row, so every index
 * that leads with `admin_id` looked as good as the primary key, and the plan said nothing about a
 * real request, which always names an admin that exists and has sessions (MOD-01-API-05d).
 */
const FIXTURE_ADMIN = '00000000-0000-7000-8000-00000000a001';
const FIXTURE_SESSION = '00000000-0000-7000-8000-00000000a002';

class Rollback extends Error {}

describe.skipIf(!ready)('hot queries: admin session lookups', () => {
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

  /** The statement a repository call sends that reads the named table. */
  const statementOf = async (
    call: () => Promise<unknown>,
    table: string,
  ): Promise<RecordedQuery> => {
    recorded.queries.length = 0;
    await call();
    const needle = table.includes('"') ? table : `"${table}"`;
    const query = recorded.queries.find((q) => q.text.includes(needle));
    if (!query) throw new Error(`the call sent no statement on ${table}`);
    return query;
  };

  /** Problems of the plan chosen with the fixture loaded; the fixture never commits. */
  const problemsWithFixture = async (
    query: RecordedQuery,
    expected: PlanExpectation,
    /** An admin outside the fixture (a committed row) that gets fixture sessions too. */
    alsoFor?: string,
    /** Plan as a prepared statement's generic plan would: the values are not known to it. */
    generic = false,
  ): Promise<string[]> => {
    let problems: string[] | undefined;
    // Every load is rolled back, which leaves its rows behind as dead ones. In a database that
    // lives long (a developer's, not CI's) they pile up, the table and its indexes look larger
    // to the planner than they are, and a plan can flip from run to run (review of #113: the
    // live list read the whole table in 2 runs of 18). Clearing them first makes each check
    // start from the same state. `PARALLEL 0`: on a database whose indexes have grown, a parallel
    // vacuum asks for shared memory that a small local container cannot give, and fails.
    await owner`VACUUM (PARALLEL 0) admin_users, admin_sessions, admin_login_attempts`;
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          SELECT CASE WHEN n = 1 THEN ${FIXTURE_ADMIN}::uuid ELSE uuid_v7() END,
                 'explain-' || n || '@example.invalid', 'Explain Fixture', 'Fixture', 'active', 'x'
          FROM generate_series(1, ${ADMINS}) AS n`;
        await tx`
          INSERT INTO admin_sessions
            (admin_id, token_hash, mfa_verified_at, created_at, idle_expires_at, expires_at,
             revoked_at, revoke_reason)
          SELECT a.id, sha256(convert_to(a.id::text || ':' || n, 'UTF8')), s.created_at,
                 s.created_at,
                 s.created_at + interval '30 minutes',
                 s.created_at + interval '8 hours',
                 CASE WHEN n > ${LIVE_PER_ADMIN} AND n % 2 = 0
                      THEN s.created_at + interval '10 minutes' END,
                 CASE WHEN n > ${LIVE_PER_ADMIN} AND n % 2 = 0 THEN 'sign_out' END
          FROM admin_users a, generate_series(1, ${SESSIONS_PER_ADMIN}) AS n,
               LATERAL (SELECT now() - n * CASE WHEN n > ${LIVE_PER_ADMIN}
                                                THEN interval '30 minutes'
                                                ELSE interval '1 minute' END AS created_at) s
          WHERE a.email LIKE 'explain-%@example.invalid' OR a.id = ${alsoFor ?? FIXTURE_ADMIN}::uuid
          ORDER BY n DESC, a.id`;
        await tx`
          UPDATE admin_sessions SET id = ${FIXTURE_SESSION}::uuid
          WHERE id = (SELECT id FROM admin_sessions WHERE admin_id = ${FIXTURE_ADMIN}::uuid LIMIT 1)`;
        await tx`
          INSERT INTO admin_login_attempts (email_hash, admin_id, step, success, created_at)
          SELECT sha256(convert_to('explain-' || n, 'UTF8')), a.id, 'password', n % 7 <> 0,
                 now() - n * interval '1 minute'
          FROM admin_users a, generate_series(1, ${SESSIONS_PER_ADMIN}) AS n
          WHERE a.email LIKE 'explain-%@example.invalid'`;
        await tx`ANALYZE admin_users, admin_sessions, admin_login_attempts`;
        await tx`SET LOCAL ROLE app_admin_api`;
        if (generic) await tx`SET LOCAL plan_cache_mode = force_generic_plan`;
        problems = planProblems(await explain(tx, query), expected);
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    if (!problems) throw new Error('the plan was not read');
    return problems;
  };

  test('the session of a cookie is found through the unique index on the token hash', async () => {
    const query = await statementOf(
      () => createAdminSessionStore(admin).resolve('explain-check-token'),
      'admin_sessions',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['admin_sessions_token_hash_key'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  // `admin_users` is small (tens of rows), so the planner may read it whole and that is right;
  // only the large table, `admin_sessions`, is held to its index.
  test('the status check reaches the session by its primary key', async () => {
    const input = {
      principal: { adminId: FIXTURE_ADMIN, sessionId: FIXTURE_SESSION },
      permission: 'explain.check',
      scoped: false,
      request: { method: 'GET', path: '/admin/v1/me', headers: new Headers(), ip: '127.0.0.1' },
    } as unknown as AdminCheckInput;
    const query = await statementOf(
      () => createPipelinePorts(admin).status(input),
      'admin_sessions',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['admin_sessions_pkey'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  // MOD-01-API-05: the sessions list and the revoke-all lookup, by admin id (GAP-MOD00-69).
  // A live query names the eight hours a live session can be old (`liveSessionAt`,
  // GAP-MOD01-25), so it walks `idx_admin_sessions_admin_created` (admin_id, created_at DESC)
  // over that admin's last eight hours. `idx_admin_sessions_live` (admin_id, where not revoked)
  // is not this list's path: it also holds every session that ended by time. It serves the
  // queries with no time bound (TRX-125): `endSessions`, which revokes every session of an admin
  // not yet revoked, and the admin directory's live-session count, per admin.
  test("the list of one admin's live sessions reads that admin's last eight hours", async () => {
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listSessions(
          { limit: 25, sort: 'created_at:desc' },
          { adminId: FIXTURE_ADMIN, live: true },
          new Date(),
        ),
      'admin_sessions',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['idx_admin_sessions_admin_created'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  test("revoke-all finds an admin's live sessions in that admin's last eight hours", async () => {
    // The update is sent only for an admin that exists, and the call writes its audit row, which
    // cannot be deleted: one synthetic admin with an address unique to this run stays behind, as
    // in the sign-in tests. It has no session, so nothing is revoked. Its address does not match
    // the fixture's `explain-%` pattern, so it never gets fixture sessions in a later run.
    const email = `revoke-all-plan-${crypto.randomUUID()}@example.invalid`;
    const [seeded] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${email}, 'Explain Fixture', 'Fixture', 'active', 'x') RETURNING id`;
    if (!seeded) throw new Error('the fixture admin was not created');
    const query = await statementOf(async () => {
      await createSessionRepository(admin).revokeAllFor({
        authority: {
          caller: {},
          adminId: seeded.id,
          sessionId: FIXTURE_SESSION,
          permissionKey: 'admins.sessions.revoke',
          reason: 'EXPLAIN check of the revoke-all lookup',
        } as never,
        adminId: seeded.id,
        at: new Date(),
      });
    }, 'update "admin_sessions"');
    expect(
      await problemsWithFixture(
        query,
        { uses: ['idx_admin_sessions_admin_created'], noSeqScanOn: ['admin_sessions'] },
        seeded.id,
      ),
    ).toEqual([]);
  });

  // The lists that include ended sessions (GAP-MOD01-21, MOD-01-API-05d). Before migration 0010
  // each was a sequential scan of the table. `idx_admin_sessions_admin_created` is (admin_id, created_at DESC);
  // `idx_admin_sessions_created` is (created_at DESC, id DESC), the list order itself.
  test("an admin's own sessions: the live ones and the newest each read an index", async () => {
    // The list is two statements (the live sessions, and the newest of all); both are checked.
    recorded.queries.length = 0;
    await createSessionRepository(admin).ownSessions(FIXTURE_ADMIN, new Date());
    const sent = recorded.queries.filter((q) => q.text.includes('"admin_sessions"'));
    expect(sent).toHaveLength(2);
    const live = sent.find((q) => q.text.includes('"revoked_at" is null'));
    const newest = sent.find((q) => !q.text.includes('"revoked_at" is null'));
    if (!live || !newest) throw new Error('the two statements of the list were not both sent');
    expect(
      await problemsWithFixture(live, {
        uses: ['idx_admin_sessions_admin_created'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
    expect(
      await problemsWithFixture(newest, {
        uses: ['idx_admin_sessions_admin_created'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  test.each([
    ['every session of one admin', { adminId: FIXTURE_ADMIN }, 'idx_admin_sessions_admin_created'],
    [
      'the ended sessions of one admin',
      { adminId: FIXTURE_ADMIN, live: false },
      'idx_admin_sessions_admin_created',
    ],
    ['every session of every admin', {}, 'idx_admin_sessions_created'],
    ['the ended sessions of every admin', { live: false }, 'idx_admin_sessions_created'],
    // The newest eight hours of the list's own index hold every live session (GAP-MOD01-25).
    ['the live sessions of every admin', { live: true }, 'idx_admin_sessions_created'],
    // The status filter (GAP-MOD01-26 (b)). `live` is the live filter again, bounded the same
    // way; `revoked` is most of the table, so the list walks its order and stops after a page.
    // `idle` and `expired` are sessions never revoked: the planner either reads them all through
    // the partial index and sorts, or walks the list order, depending on how many there are.
    // Either is an index and never the whole table, so both are accepted.
    [
      'the live sessions of every admin by status',
      { status: 'live' },
      'idx_admin_sessions_created',
    ],
    [
      'the idle sessions of every admin',
      { status: 'idle' },
      ['idx_admin_sessions_created', 'idx_admin_sessions_live'],
    ],
    [
      'the expired sessions of every admin',
      { status: 'expired' },
      ['idx_admin_sessions_created', 'idx_admin_sessions_live'],
    ],
    ['the revoked sessions of every admin', { status: 'revoked' }, 'idx_admin_sessions_created'],
    [
      'the revoked sessions of one admin',
      { adminId: FIXTURE_ADMIN, status: 'revoked' },
      'idx_admin_sessions_admin_created',
    ],
  ] as const)(
    'the admin list of %s reads an index, never the whole table',
    async (_, filter, index) => {
      const query = await statementOf(
        () =>
          createSessionRepository(admin).listSessions(
            { limit: 25, sort: 'created_at:desc' },
            filter,
            new Date(),
          ),
        'admin_sessions',
      );
      // One of the accepted indexes, and never a read of the whole table.
      const accepted: readonly string[] = typeof index === 'string' ? [index] : index;
      const found: string[][] = [];
      for (const name of accepted) {
        found.push(
          await problemsWithFixture(query, { uses: [name], noSeqScanOn: ['admin_sessions'] }),
        );
      }
      expect(found.some((problems) => problems.length === 0) ? [] : found).toEqual([]);
    },
  );

  test('a later page of the admin list starts from the cursor through the same index', async () => {
    // The cursor of the newest fixture row: the page after it is found by the row comparison
    // `(created_at, id) < (...)`, which the (created_at DESC, id DESC) index answers directly.
    const cursor = Buffer.from(
      JSON.stringify({
        v: 1,
        l: 'admin.sessions',
        s: 'created_at',
        t: 'n',
        k: String(BigInt(Date.now()) * 1000n),
        i: FIXTURE_SESSION,
      }),
    ).toString('base64url');
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listSessions(
          { limit: 25, sort: 'created_at:desc', cursor },
          {},
          new Date(),
        ),
      'admin_sessions',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['idx_admin_sessions_created'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  test('the sign-in log reads its index on time and id (GAP-MOD01-19 c)', async () => {
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listLoginAttempts(
          { limit: 25, sort: 'created_at:desc' },
          {},
        ),
      'admin_login_attempts',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['idx_admin_login_created'],
        noSeqScanOn: ['admin_login_attempts'],
      }),
    ).toEqual([]);
  });

  // The sign-in log's filters (GAP-MOD01-64, TRX-201). One admin over a period reads that
  // admin's range of `idx_admin_login_admin` (admin_id, created_at DESC, id DESC, migration 0050),
  // the list order itself; the failures over a period read the partial index on failures, which
  // the literal `success = false` matches. The period is the fixture's last two hours: a twentieth
  // of the rows are one admin's, a seventh are failures. Committed rows of other tests do not
  // move either plan: with 10,000 more in the period, half of them failures, both held (P-0380);
  // only when failures are most of a period does walking the list order become the cheaper read.
  test.each([
    [
      'one admin over a period',
      { adminId: FIXTURE_ADMIN, from: -2, to: 1 },
      'idx_admin_login_admin',
    ],
    [
      'the failures over a period',
      { success: false, from: -2, to: 1 },
      'idx_admin_login_failed_recent',
    ],
  ] as const)('the sign-in log of %s reads its index', async (_, filter, index) => {
    const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listLoginAttempts(
          { limit: 25, sort: 'created_at:desc' },
          { ...filter, from: hours(filter.from), to: hours(filter.to) },
        ),
      'admin_login_attempts',
    );
    expect(
      await problemsWithFixture(query, { uses: [index], noSeqScanOn: ['admin_login_attempts'] }),
    ).toEqual([]);
  });

  // The repository writes the result filter as the literal `success = false`, not a bound value:
  // a generic plan (a prepared statement planned once, values unknown) can then still prove the
  // partial index's `WHERE success = false`. With `success = $n` only a custom plan could use it,
  // so this check, planned generically, fails if the literal ever becomes a parameter (review of
  // #382).
  test('the failures filter matches the partial index even in a generic plan', async () => {
    const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listLoginAttempts(
          { limit: 25, sort: 'created_at:desc' },
          { success: false, from: hours(-2), to: hours(1) },
        ),
      'admin_login_attempts',
    );
    expect(query.text).toContain('= false');
    expect(
      await problemsWithFixture(
        query,
        { uses: ['idx_admin_login_failed_recent'], noSeqScanOn: ['admin_login_attempts'] },
        undefined,
        true,
      ),
    ).toEqual([]);
  });

  test('the check fails on a lookup with no index (proof that it can fail)', async () => {
    const unindexed: RecordedQuery = {
      text: 'select "id" from "admin_sessions" where "user_agent" = $1',
      params: ['none'],
    };
    expect(
      await problemsWithFixture(unindexed, {
        uses: ['admin_sessions_token_hash_key'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([
      'index admin_sessions_token_hash_key is not used',
      'sequential scan on admin_sessions',
    ]);
  });
});
