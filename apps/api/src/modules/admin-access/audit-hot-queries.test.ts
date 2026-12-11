import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuditFilters } from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import {
  acquireSharedTablesLock,
  explain,
  planNodes,
  recordQueries,
  type PlanNode,
  type RecordedQuery,
} from '@1minitman/db/test-support';
import postgres from 'postgres';
import { createAuditLogRepository } from './infrastructure/audit-repository';
import { createRbacReader } from './infrastructure/rbac-reader';

// EXPLAIN checks for the audit search (MOD-01-API-10, rule 39; 1MM-DB-04 §12). Rule 39 caps a
// search at 31 days "so partitions are pruned": each check reads the plan of the statement the
// repository really sends and asserts that only the monthly partitions the range touches are read.
// The fixture (40 admins, 60,000 rows over about 35 days) is loaded, analysed and rolled back in
// one transaction; the chain trigger is skipped while it loads (`session_replication_role`,
// owner only), since one advisory-locked hash per row would take minutes. The plan is read as
// `app_admin_api`. Needs a local PostgreSQL; away from CI it skips without one.
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
if (!ready && process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0') {
  throw new Error(
    'EXPLAIN checks cannot run in CI: ADMIN_DATABASE_URL or DATABASE_MIGRATION_URL is missing.',
  );
}

const DAY_MS = 86_400_000;
const ROWS = 60_000;
/** One fixture row every 50 seconds, newest first: about 35 days. */
const SPACING_SECONDS = 50;
const FIXTURE_ADMIN = '00000000-0000-7000-8000-00000000a0a1';

class Rollback extends Error {}

/** `admin_audit_log_pYYYYMM` for every month the range touches. */
const partitionsOf = (from: Date, to: Date): string[] => {
  const names: string[] = [];
  const month = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (month.getTime() <= to.getTime()) {
    names.push(
      `admin_audit_log_p${month.getUTCFullYear()}${String(month.getUTCMonth() + 1).padStart(2, '0')}`,
    );
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  return names;
};

/** The audit relations a plan reads, by name. */
const auditRelations = (plan: PlanNode): string[] =>
  planNodes(plan)
    .map((node) => node['Relation Name'])
    .filter((name): name is string => Boolean(name?.startsWith('admin_audit_log')));

const seqScans = (plan: PlanNode): string[] =>
  planNodes(plan)
    .filter((node) => node['Node Type'] === 'Seq Scan')
    .map((node) => node['Relation Name'] ?? '')
    .filter((name) => name.startsWith('admin_audit_log'));

describe.skipIf(!ready)('hot queries: the audit search (rule 39)', () => {
  let admin: Database;
  let owner: postgres.Sql;
  const recorded = recordQueries();
  const to = new Date();
  const from = new Date(to.getTime() - 31 * DAY_MS);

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

  const listStatement = async (filters: AuditFilters): Promise<RecordedQuery> => {
    recorded.queries.length = 0;
    await createAuditLogRepository(admin).list(
      { limit: 50, sort: 'created_at:desc' },
      { from, to },
      filters,
    );
    const query = recorded.queries.find((q) => q.text.includes('"admin_audit_log"'));
    if (!query) throw new Error('the search sent no statement on admin_audit_log');
    return query;
  };

  /** The plans chosen with the fixture loaded once; the fixture never commits. */
  const plansWithFixture = async (queries: RecordedQuery[]): Promise<PlanNode[]> => {
    const plans: PlanNode[] = [];
    // Partition DDL (the line below, when a month is missing) can meet the worker's partition
    // test in another package; both take the shared-tables lock, so one waits (test-env.ts).
    const release = await acquireSharedTablesLock(process.env.WORKER_DATABASE_URL ?? ownerUrl);
    await owner
      .begin(async (tx) => {
        // The baseline creates partitions from November 2026 on; `partitions.ensure` keeps them
        // ahead. Outside that window the two months are made here, inside the rollback.
        await tx`SELECT ensure_monthly_partitions('admin_audit_log',
          (date_trunc('month', now()) - interval '1 month')::date, 2)`;
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          SELECT CASE WHEN n = 1 THEN ${FIXTURE_ADMIN}::uuid ELSE uuid_v7() END,
                 'explain-audit-' || n || '@example.invalid', 'Explain Fixture', 'Fixture',
                 'active', 'x'
          FROM generate_series(1, 40) AS n`;
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO admin_audit_log
            (created_at, actor_kind, admin_id, permission_key, action, target_type, target_id,
             reason, approval_id, request_id)
          SELECT now() - n * ${SPACING_SECONDS} * interval '1 second',
                 CASE WHEN n % 10 = 0 THEN 'system'::actor_kind_t ELSE 'admin' END,
                 CASE WHEN n % 10 = 0 THEN NULL ELSE a.id END,
                 (ARRAY['users.ban', 'users.read', 'cases.read', 'approvals.decide'])[1 + n % 4],
                 (ARRAY['member.ban', 'member.warn', 'case.close', 'grant.create'])[1 + n % 4],
                 (ARRAY['member', 'case', 'admin_session'])[1 + n % 3], 'm-' || (n % 5000),
                 CASE WHEN n % 3 = 0 THEN 'synthetic reason' END,
                 CASE WHEN n % 50 = 0 THEN uuid_v7() END, 'req-' || n
          FROM generate_series(1, ${ROWS}) AS n
          JOIN LATERAL (SELECT id FROM admin_users
                        WHERE email = 'explain-audit-' || (1 + n % 40) || '@example.invalid') a
            ON true
          ORDER BY n DESC`;
        await tx`SET LOCAL session_replication_role = origin`;
        await tx`ANALYZE admin_audit_log, admin_users`;
        await tx`SET LOCAL ROLE app_admin_api`;
        for (const query of queries) plans.push(await explain(tx, query));
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      })
      .finally(release);
    if (plans.length !== queries.length) throw new Error('the plans were not read');
    return plans;
  };

  const touched = partitionsOf(from, to);

  /** One fixture load (about 2 s) per test, so each test gets more than the default 5 s. */
  const FIXTURE_TEST_MS = 60_000;

  const plansOf = async (all: AuditFilters[]) => {
    const queries: RecordedQuery[] = [];
    for (const filters of all) queries.push(await listStatement(filters));
    return plansWithFixture(queries);
  };

  test(
    'a 31-day search reads only the partitions of its months',
    async () => {
      const plans = await plansOf([
        {},
        { admin_id: FIXTURE_ADMIN },
        { action: 'member.' },
        { approval_id: '00000000-0000-7000-8000-00000000b0b1' },
        { q: 'req-123' },
      ]);
      for (const plan of plans) {
        const relations = auditRelations(plan);
        expect(relations.length).toBeGreaterThan(0);
        for (const relation of relations) expect(touched).toContain(relation);
      }
    },
    FIXTURE_TEST_MS,
  );

  test(
    'the newest page and the admin and target filters read an index, never the whole range',
    async () => {
      const plans = await plansOf([
        {},
        { admin_id: FIXTURE_ADMIN },
        { target_type: 'member', target_id: 'm-77' },
      ]);
      for (const plan of plans) expect(seqScans(plan)).toEqual([]);
    },
    FIXTURE_TEST_MS,
  );

  test(
    'the check fails on a range it does not prune (proof that it can fail)',
    async () => {
      const query = await listStatement({});
      const wide: RecordedQuery = {
        text: query.text,
        // The two range bounds are the first two parameters: one year wide reaches other months.
        params: [new Date(to.getTime() - 365 * DAY_MS).toISOString(), ...query.params.slice(1)],
      };
      const [plan] = await plansWithFixture([wide]);
      const relations = auditRelations(plan!);
      expect(relations.some((relation) => !touched.includes(relation))).toBe(true);
    },
    FIXTURE_TEST_MS,
  );

  test(
    "a role's history reads idx_audit_target in every partition, never a whole partition (TRX-183)",
    async () => {
      // A committed role with three grants, so the statement has all three conditions and each
      // list holds more than one id; removed after.
      const suffix = crypto
        .randomUUID()
        .slice(0, 8)
        .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
      const [made] = await owner<{ id: string }[]>`
        INSERT INTO admin_roles (key, name, description)
        VALUES (${`explain_history_${suffix}`}, 'Explain history', 'EXPLAIN fixture role')
        RETURNING id`;
      const grantees = await owner<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        SELECT 'explain-history-' || ${suffix} || '-' || n || '@example.invalid',
               'Explain Fixture', 'Fixture', 'active', 'x'
        FROM generate_series(1, 3) AS n
        RETURNING id`;
      const roleId = made?.id ?? '';
      const granteeIds = grantees.map((row) => row.id);
      let query: RecordedQuery | undefined;
      let grantIds: string[] | undefined;
      try {
        grantIds = (
          await owner<{ id: string }[]>`
            INSERT INTO admin_user_roles (admin_id, role_id)
            SELECT unnest(${granteeIds}::uuid[]), ${roleId}
            RETURNING id`
        ).map((row) => row.id);
        recorded.queries.length = 0;
        await createRbacReader(admin).roleHistory(roleId, { limit: 50, sort: 'created_at:desc' });
        query = recorded.queries.find((q) => q.text.includes('"admin_audit_log"'));
      } finally {
        await owner`DELETE FROM admin_user_roles WHERE role_id = ${roleId}`;
        await owner`DELETE FROM admin_users WHERE id = ANY(${granteeIds}::uuid[])`;
        await owner`DELETE FROM admin_roles WHERE id = ${roleId}`;
      }
      if (!query) throw new Error('the history sent no statement on admin_audit_log');
      expect(query.text).toContain("'admin_user_role'");
      expect(query.text).toContain("'admin_user'");
      // Each list is one `text[]` parameter, never one parameter per id: a role with tens of
      // thousands of grants would pass PostgreSQL's 65,535 parameters to a statement.
      const bound = query.params.map(String);
      if (!grantIds) throw new Error('the grants were not made');
      for (const id of [...grantIds, ...granteeIds]) expect(bound).not.toContain(id);
      const lists = bound
        .filter((param) => param.startsWith('{'))
        .map((param) => param.slice(1, -1).split(',').sort());
      expect(lists).toEqual(expect.arrayContaining([[...grantIds].sort(), [...granteeIds].sort()]));
      const [plan] = await plansWithFixture([query]);
      // The history has no time range, so every partition is planned. Each partition holding
      // the fixture's rows is read by idx_audit_target alone; an empty one (a future month,
      // never analysed) may be scanned, at no cost.
      const filled = planNodes(plan!).filter((node) =>
        touched.includes(node['Relation Name'] ?? ''),
      );
      expect(filled.length).toBeGreaterThan(0);
      for (const node of filled) {
        const indexes = planNodes(node)
          .map((child) => child['Index Name'])
          .filter(Boolean);
        expect(indexes.length).toBeGreaterThan(0);
        for (const index of indexes) {
          expect(index).toBe(`${node['Relation Name']}_target_type_target_id_created_at_idx`);
        }
      }
      for (const relation of seqScans(plan!)) expect(touched).not.toContain(relation);
    },
    FIXTURE_TEST_MS,
  );
});
