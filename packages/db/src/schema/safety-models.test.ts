import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getTableColumns, getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  ABUSE_RULE_SURFACES,
  abuseRuleHits,
  abuseRules,
  adminMacros,
  AGE_CHECK_STATUSES,
  ageVerificationRequests,
  appealEvidence,
  BLOCK_SURFACES,
  blocks,
  DECISION_REASON_DOMAINS,
  EVIDENCE_FROZEN_STATES,
  decisionReasons,
  IDENTITY_LINK_REVIEWS,
  IDENTITY_LINK_TYPES,
  identityLinks,
  MACRO_DOMAINS,
  moderationCaseWatchers,
  REPORT_CONTEXTS,
  REPORT_EVIDENCE_KINDS,
  REPORT_STATUSES,
  REPORT_SUBJECTS,
  reportEvidence,
  reports,
  riskDevices,
  riskIps,
  RULE_ACTIONS,
  RULE_KINDS,
  TRUST_SIGNALS,
  trustSignals,
  UNBLOCK_VIA,
  users,
} from './index';

// MOD-09-DB-01 (P-0479): the trust-and-safety models match their tables on PostgreSQL 16, column
// for column, and the value lists match the enums and CHECKs [1MM-STD-01 §3.3 Models]. The admin
// login is used with app.env = staging; every row is synthetic and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

const TABLES: PgTable[] = [
  reports,
  reportEvidence,
  moderationCaseWatchers,
  appealEvidence,
  ageVerificationRequests,
  abuseRules,
  abuseRuleHits,
  riskDevices,
  riskIps,
  identityLinks,
  trustSignals,
  adminMacros,
  decisionReasons,
  blocks,
];

describe.skipIf(!ready)('MOD-09 trust-and-safety models on PostgreSQL', () => {
  let admin: Database;
  const suffix = crypto.randomUUID().slice(0, 8);

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model names every column of the table, and no other',
    async (name, table) => {
      const rows = await admin.db.execute<{ column: string; nullable: string }>(sql`
        SELECT column_name AS column, is_nullable AS nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = ${name} ORDER BY column_name`);
      const model = Object.values(getTableColumns(table))
        .map((c) => ({ column: c.name, nullable: c.notNull ? 'NO' : 'YES' }))
        .sort((a, b) => a.column.localeCompare(b.column));
      expect(model).toEqual([...rows]);
    },
  );

  const enumValues = async (type: string) =>
    (
      await admin.db.execute<{ value: string }>(sql`
        SELECT e.enumlabel AS value FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = ${type} ORDER BY e.enumsortorder`)
    ).map((r) => r.value);

  test('the enum value lists match the database', async () => {
    expect(await enumValues('report_subject_t')).toEqual([...REPORT_SUBJECTS]);
    expect(await enumValues('report_context_t')).toEqual([...REPORT_CONTEXTS]);
    expect(await enumValues('report_status_t')).toEqual([...REPORT_STATUSES]);
    expect(await enumValues('rule_kind_t')).toEqual([...RULE_KINDS]);
    expect(await enumValues('rule_action_t')).toEqual([...RULE_ACTIONS]);
  });

  /** The quoted values of a CHECK constraint's IN / ANY list. */
  const checkValues = async (table: string, constraint: string) => {
    const [row] = await admin.db.execute<{ definition: string }>(sql`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = ${table}::regclass AND conname = ${constraint}`);
    return [...(row?.definition ?? '').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
  };

  test('the CHECK value lists match the database', async () => {
    expect(await checkValues('report_evidence', 'report_evidence_kind_check')).toEqual([
      ...REPORT_EVIDENCE_KINDS,
    ]);
    // P-1063 (migration 0316): the frozen copy's state, on both evidence tables.
    for (const table of ['report_evidence', 'appeal_evidence']) {
      expect(await checkValues(table, `${table}_frozen_state_check`)).toEqual([
        ...EVIDENCE_FROZEN_STATES,
      ]);
    }
    expect(
      await checkValues('age_verification_requests', 'age_verification_requests_status_check'),
    ).toEqual([...AGE_CHECK_STATUSES]);
    expect(await checkValues('abuse_rules', 'abuse_rules_applies_to_check')).toEqual([
      ...ABUSE_RULE_SURFACES,
    ]);
    expect(await checkValues('identity_links', 'identity_links_link_type_check')).toEqual([
      ...IDENTITY_LINK_TYPES,
    ]);
    expect(await checkValues('identity_links', 'identity_links_review_status_check')).toEqual([
      ...IDENTITY_LINK_REVIEWS,
    ]);
    expect(await checkValues('trust_signals', 'trust_signals_signal_check')).toEqual([
      ...TRUST_SIGNALS,
    ]);
    expect(await checkValues('admin_macros', 'admin_macros_domain_check')).toEqual([
      ...MACRO_DOMAINS,
    ]);
    expect(await checkValues('decision_reasons', 'decision_reasons_domain_check')).toEqual([
      ...DECISION_REASON_DOMAINS,
    ]);
    expect(await checkValues('blocks', 'blocks_surface_check')).toEqual([...BLOCK_SURFACES]);
    expect(await checkValues('blocks', 'blocks_unblock_via_check')).toEqual([...UNBLOCK_VIA]);
  });

  test('insert through the models, read back with the defaults', async () => {
    const seen = await rolledBack(async (tx) => {
      const [a, b] = await tx
        .insert(users)
        .values([
          { email: `db-test-mod09-${suffix}-1@example.com` },
          { email: `db-test-mod09-${suffix}-2@example.com` },
        ])
        .returning({ id: users.id });
      const [report] = await tx
        .insert(reports)
        .values({
          reporterId: a!.id,
          reportedUserId: b!.id,
          subjectType: 'user',
          context: 'spec_profile',
          reasonKey: 'fake',
          severity: 2,
          slaDueAt: new Date(Date.now() + 3_600_000),
        })
        .returning();
      const [block] = await tx
        .insert(blocks)
        .values({ blockerId: a!.id, blockedId: b!.id, surface: 'report' })
        .returning();
      const [rule] = await tx
        .insert(abuseRules)
        .values({
          key: `test.rule_${suffix}`,
          kind: 'keyword',
          pattern: 'x',
          appliesTo: ['bio', 'report'],
          action: 'flag',
          locales: ['en', 'pcm'],
        })
        .returning();
      const [hit] = await tx
        .insert(abuseRuleHits)
        .values({ ruleId: rule!.id, userId: a!.id, surface: 'bio', actionTaken: 'flag' })
        .returning();
      const [age] = await tx
        .insert(ageVerificationRequests)
        .values({ userId: b!.id, submittedAt: new Date() })
        .returning();
      return { report, block, rule, hit, age };
    });
    expect(seen.report).toMatchObject({
      status: 'open',
      includeMessages: true,
      alsoBlocked: false,
      duplicateOf: null,
    });
    expect(seen.report?.publicRef).toMatch(/^R-\d+$/);
    expect(seen.block?.unblockedAt).toBeNull();
    expect(seen.block!.undoUntil.getTime()).toBeGreaterThan(seen.block!.createdAt.getTime());
    expect(seen.rule).toMatchObject({
      appliesTo: ['bio', 'report'],
      locales: ['en', 'pcm'],
      threshold: {},
      version: 1,
      isActive: true,
      name: '',
    });
    expect(typeof seen.hit?.id).toBe('number');
    expect(seen.age).toMatchObject({ status: 'open', mediaId: null, decidedAt: null });
    expect(seen.age?.submittedAt).toBeInstanceOf(Date);
  });
});
