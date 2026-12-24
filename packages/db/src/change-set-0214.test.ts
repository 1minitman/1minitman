import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0214_abuse_auto_restrict.sql (MOD-09-WRK-followup-abuse-auto-restrict, P-0680,
// TRX-460, GAP-MOD09-30): the two stamp columns of `abuse_rule_hits` and the pending index; the
// backfill, so an `auto_restrict` hit recorded before 0214 is stamped and never taken by
// `abuse.auto_restrict` (a flag hit is left alone); the grants (only the worker updates a hit,
// and only `user_id` and the stamp); the `abuse_rule` sanction reason (not a minor category, so a
// restriction may use it, P-0695); the case SLA key; the job in the catalogue. Re-runs happen in
// an owner transaction that is rolled back.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const migration = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0214_abuse_auto_restrict.sql'),
  'utf8',
);

class Rollback extends Error {}

const rolledBack = async <T>(run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  try {
    await owner.begin(async (tx) => {
      out = await run(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
};

const COLUMNS = [
  'id',
  'rule_id',
  'user_id',
  'surface',
  'subject_ref',
  'action_taken',
  'created_at',
  'restriction_handled_at',
  'restriction_id',
];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0214 · abuse rules restrict through the worker', () => {
  test('abuse_rule_hits gains the stamp and the restriction, with a pending-only index', async () => {
    const columns = await owner<{ name: string; type: string; nullable: string }[]>`
      SELECT column_name AS name, data_type AS type, is_nullable AS nullable
        FROM information_schema.columns
       WHERE table_name = 'abuse_rule_hits'
         AND column_name IN ('restriction_handled_at', 'restriction_id')
       ORDER BY column_name`;
    expect(columns.map((c) => ({ ...c }))).toEqual([
      { name: 'restriction_handled_at', type: 'timestamp with time zone', nullable: 'YES' },
      { name: 'restriction_id', type: 'uuid', nullable: 'YES' },
    ]);
    const [fk] = await owner<{ target: string; on_delete: string }[]>`
      SELECT confrelid::regclass::text AS target, confdeltype AS on_delete
        FROM pg_constraint
       WHERE conrelid = 'abuse_rule_hits'::regclass AND contype = 'f'
         AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
                              WHERE attrelid = 'abuse_rule_hits'::regclass
                                AND attname = 'restriction_id')]::smallint[]`;
    expect({ ...fk }).toEqual({ target: 'account_restrictions', on_delete: 'n' });
    const [index] = await owner<{ def: string }[]>`
      SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index
       WHERE indexrelid = 'idx_rule_hits_restrict_pending'::regclass`;
    expect(index!.def).toContain("action_taken = 'auto_restrict'");
    expect(index!.def).toContain('restriction_handled_at IS NULL');
    expect(index!.def).toContain('user_id IS NOT NULL');
  });

  test('only the worker updates a hit, and only user_id and the stamp', async () => {
    const rows = await owner<{ role: string; columns: string[] | null }[]>`
      SELECT r.role,
             array_agg(c ORDER BY c) FILTER (
               WHERE has_column_privilege(r.role, 'abuse_rule_hits', c, 'UPDATE')) AS columns
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r(role)
        CROSS JOIN unnest(${COLUMNS}::text[]) AS c
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role)
       GROUP BY r.role ORDER BY r.role`;
    const held = Object.fromEntries(rows.map((row) => [row.role, row.columns ?? []]));
    for (const role of Object.keys(held)) {
      expect(held[role]).toEqual(
        role === 'app_worker' ? ['restriction_handled_at', 'restriction_id', 'user_id'] : [],
      );
    }
    // Inserting stays as it was: the evaluators add hits. The consoles (the admin API and the
    // worker) read them; the member API only inserts, so since P-0962 (TRX-737) it reads none.
    const [kept] = await owner<{ inserts: boolean[]; selects: string[] }[]>`
      SELECT array_agg(has_table_privilege(role, 'abuse_rule_hits', 'INSERT')) AS inserts,
             coalesce(array_agg(role ORDER BY role)
                        FILTER (WHERE has_table_privilege(role, 'abuse_rule_hits', 'SELECT')),
                      '{}') AS selects
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS role
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role)`;
    expect((kept!.inserts ?? []).every(Boolean)).toBe(true);
    expect(kept!.selects).toEqual(['app_admin_api', 'app_worker']);
  });

  test('a hit recorded before 0214 is stamped, so the job never takes it; a flag hit is not', async () => {
    const seen = await rolledBack(async (tx) => {
      const [rule] = await tx<{ id: string }[]>`
        SELECT id::text AS id FROM abuse_rules WHERE key = 'money.reports'`;
      const [old] = await tx<{ id: string }[]>`
        INSERT INTO abuse_rule_hits (rule_id, surface, action_taken, created_at)
        VALUES (${rule!.id}::uuid, 'report', 'auto_restrict', now() - interval '3 days')
        RETURNING id::text AS id`;
      const [flag] = await tx<{ id: string }[]>`
        INSERT INTO abuse_rule_hits (rule_id, surface, action_taken)
        VALUES (${rule!.id}::uuid, 'report', 'flag')
        RETURNING id::text AS id`;
      await tx.unsafe(migration);
      const first = await tx<{ id: string; stamped: boolean; at_created: boolean | null }[]>`
        SELECT id::text AS id, restriction_handled_at IS NOT NULL AS stamped,
               restriction_handled_at = created_at AS at_created
          FROM abuse_rule_hits WHERE id IN (${old!.id}::bigint, ${flag!.id}::bigint)
         ORDER BY abuse_rule_hits.id`;
      const [stampedAt] = await tx<{ at: string }[]>`
        SELECT restriction_handled_at::text AS at FROM abuse_rule_hits
         WHERE id = ${old!.id}::bigint`;
      // A second run changes nothing: the backfill only takes rows not yet stamped.
      await tx.unsafe(migration);
      const [again] = await tx<{ at: string }[]>`
        SELECT restriction_handled_at::text AS at FROM abuse_rule_hits
         WHERE id = ${old!.id}::bigint`;
      const [pending] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM abuse_rule_hits
         WHERE id = ${old!.id}::bigint AND action_taken = 'auto_restrict'
           AND restriction_handled_at IS NULL`;
      return {
        old: old!.id,
        first,
        stampedAt: stampedAt!.at,
        again: again!.at,
        pending: pending!.n,
      };
    });
    expect(seen.first.map((r) => ({ ...r }))).toEqual([
      { id: seen.old, stamped: true, at_created: true },
      { id: expect.any(String), stamped: false, at_created: null },
    ]);
    expect(seen.again).toBe(seen.stampedAt);
    expect(seen.pending).toBe(0);
  });

  test('the abuse_rule sanction reason allows a restriction (not a minor category)', async () => {
    const [reason] = await owner`
      SELECT category, label_key, member_message_key, is_permanent, is_active
        FROM decision_reasons WHERE domain = 'sanction' AND code = 'abuse_rule'`;
    expect({ ...reason }).toEqual({
      category: 'abuse_rule',
      label_key: 'reason.sanction.abuse_rule',
      member_message_key: 'sanction.abuse_rule',
      is_permanent: false,
      is_active: true,
    });
  });

  test('safety.auto_restrict_case_sla_minutes: 1440, an int bounded 15..10080, safety, not public', async () => {
    const [key] = await owner`
      SELECT value, value_type AS type, is_public AS public, min_value::text AS min,
             max_value::text AS max, unit, group_key AS group
        FROM remote_config WHERE key = 'safety.auto_restrict_case_sla_minutes'`;
    expect({ ...key }).toEqual({
      value: 1440,
      type: 'int',
      public: false,
      min: '15',
      max: '10080',
      unit: 'minutes',
      group: 'safety',
    });
  });

  test('abuse.auto_restrict runs every minute', async () => {
    const [job] = await owner`
      SELECT cron, is_active, run_now_allowed, is_destructive, module
        FROM worker_jobs WHERE name = 'abuse.auto_restrict'`;
    expect({ ...job }).toEqual({
      cron: '* * * * *',
      is_active: true,
      run_now_allowed: false,
      is_destructive: false,
      module: 'A17',
    });
  });
});
