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
// sessions) that is loaded, analysed and rolled back in one transaction. The plan is read as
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
const NOBODY = '00000000-0000-7000-8000-000000000000';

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
  ): Promise<string[]> => {
    let problems: string[] | undefined;
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
          SELECT 'explain-' || n || '@example.invalid', 'Explain Fixture', 'Fixture', 'active', 'x'
          FROM generate_series(1, ${ADMINS}) AS n`;
        await tx`
          INSERT INTO admin_sessions
            (admin_id, token_hash, mfa_verified_at, created_at, idle_expires_at, expires_at)
          SELECT a.id, sha256(convert_to(a.id::text || ':' || n, 'UTF8')), now(), now(),
                 now() + interval '30 minutes', now() + interval '8 hours'
          FROM admin_users a, generate_series(1, ${SESSIONS_PER_ADMIN}) AS n
          WHERE a.email LIKE 'explain-%@example.invalid'`;
        await tx`ANALYZE admin_users, admin_sessions`;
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
      principal: { adminId: NOBODY, sessionId: NOBODY },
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
  // `idx_admin_sessions_live` is on (admin_id) where the session is not revoked, so it serves a
  // query that asks for live sessions. A sort after the index is expected: one admin has few
  // sessions and no index carries the list order.
  test("the list of one admin's live sessions uses the index on live sessions", async () => {
    const query = await statementOf(
      () =>
        createSessionRepository(admin).listSessions(
          { limit: 25, sort: 'created_at' },
          { adminId: NOBODY, live: true },
          new Date(),
        ),
      'admin_sessions',
    );
    expect(
      await problemsWithFixture(query, {
        uses: ['idx_admin_sessions_live'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  test("revoke-all finds an admin's live sessions through the index on live sessions", async () => {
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
          sessionId: NOBODY,
          permissionKey: 'admins.sessions.revoke',
          reason: 'EXPLAIN check of the revoke-all lookup',
        } as never,
        adminId: seeded.id,
        at: new Date(),
      });
    }, 'update "admin_sessions"');
    expect(
      await problemsWithFixture(query, {
        uses: ['idx_admin_sessions_live'],
        noSeqScanOn: ['admin_sessions'],
      }),
    ).toEqual([]);
  });

  // Not checked here: lists that include ended sessions (the own sessions list, and the admin
  // list without `live=true`) filter on admin_id alone, which the partial index cannot serve.
  // With this fixture both are planned as a sequential scan; see the gap in the MOD-00 plan.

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
