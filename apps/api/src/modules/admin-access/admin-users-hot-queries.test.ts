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
import { createAdminDirectory } from './infrastructure/admin-directory';

// EXPLAIN checks for the admin list (MOD-01-API-08, migration 0012; 1MM-DB-03 §8.1). Each sort of
// `GET /admins` walks its own index, `(display_name, id)` or `(created_at, id)`, and stops after a
// page, instead of reading and sorting the whole of `admin_users`. The statement checked is the one
// `createAdminDirectory().list` sends, explained as `app_admin_api` against a synthetic fixture of
// 5,000 admins that is loaded, analysed and rolled back in one transaction. The real table is far
// smaller; the fixture is large enough that reading it whole would be the planner's wrong choice.
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
if (!ready && process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0') {
  throw new Error(
    'EXPLAIN checks cannot run in CI: ADMIN_DATABASE_URL or DATABASE_MIGRATION_URL is missing.',
  );
}

const ADMINS = 5000;
const READER = '00000000-0000-7000-8000-00000000b001';

class Rollback extends Error {}

describe.skipIf(!ready)('hot queries: the admin list (migration 0012)', () => {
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

  const listStatement = async (sort: string): Promise<RecordedQuery> => {
    recorded.queries.length = 0;
    await createAdminDirectory(admin).list(READER, { limit: 25, sort }, {});
    const query = recorded.queries.find((q) => q.text.includes('FROM admin_users LEFT JOIN'));
    if (!query) throw new Error('the list sent no statement on admin_users');
    return query;
  };

  const problemsWithFixture = async (
    query: RecordedQuery,
    expected: PlanExpectation,
  ): Promise<string[]> => {
    let problems: string[] | undefined;
    await owner`VACUUM (PARALLEL 0) admin_users`;
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash, created_at)
          SELECT 'explain-list-' || n || '@example.invalid', 'Explain Fixture',
                 'Fixture ' || lpad(n::text, 5, '0'), 'active', 'x',
                 now() - n * interval '1 hour'
          FROM generate_series(1, ${ADMINS}) AS n`;
        await tx`ANALYZE admin_users`;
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

  test('the default sort, newest first, walks (created_at, id)', async () => {
    expect(
      await problemsWithFixture(await listStatement('created_at:desc'), {
        uses: ['idx_admin_users_created'],
        noSeqScanOn: ['admin_users'],
      }),
    ).toEqual([]);
  });

  test('the display-name sort walks (display_name, id)', async () => {
    expect(
      await problemsWithFixture(await listStatement('display_name:asc'), {
        uses: ['idx_admin_users_display_name'],
        noSeqScanOn: ['admin_users'],
      }),
    ).toEqual([]);
  });
});
