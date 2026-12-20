import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { databaseReady, withRemoteConfigForTest, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';
import { recordTrustSignal, TRUST_SIGNAL_KINDS, TrustSignalWeightMissing } from './trust-signals';

// Proves migration 0098_abuse_rule_evaluator.sql and its roles.sql line (MOD-09-API-02, P-0482,
// TRX-275): MOD-09 rules 28 (an edit bumps the version), 30 (auto_restrict only on velocity and
// classifier rules), 31 (failures hold no text), 32 (the contact-detail filter covers names) and
// 33 (trust signals: the member API writes them with the configured weight and cannot read them).
// Rule rows are written in transactions that are rolled back; the one member is deleted at the end.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  member: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

class Rollback extends Error {}

/** Runs `fn` as the owner in a transaction that is always rolled back. */
const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

const sqlState = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    const failed = error as { code?: string; cause?: { code?: string } };
    return failed.code ?? failed.cause?.code ?? String(error);
  }
};

describe.skipIf(!ready)('migration 0098: the abuse-rule evaluator and trust signals', () => {
  let member: Database;
  let worker: Database;
  const userId = crypto.randomUUID();

  beforeAll(async () => {
    member = createDatabase({ url: urls.member ?? '', surface: 'member', appEnv: 'local', max: 1 });
    worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO users (id, email, first_name)
                     VALUES (${userId}::uuid, ${`trust0098-${userId}@example.invalid`}, 'Synthetic')`),
    );
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () => worker.sql`DELETE FROM users WHERE id = ${userId}::uuid`,
      urls.worker,
    );
    await member.close();
    await worker.close();
    await owner.end();
  }, 120_000);

  test('rule 28: an edit of what the evaluator reads bumps the version; nothing else does', async () => {
    await rolledBack(async (tx) => {
      const [created] = await tx<{ id: string; version: number }[]>`
        INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action)
        VALUES ('test.0098_version', 'Version', 'regex', 'a', '{bio}', 'flag')
        RETURNING id, version`;
      expect(created!.version).toBe(1);
      const versionAfter = async (change: postgres.PendingQuery<postgres.Row[]>) => {
        await change;
        const [row] = await tx<{ version: number }[]>`
          SELECT version FROM abuse_rules WHERE id = ${created!.id}`;
        return row!.version;
      };
      const id = created!.id;
      expect(await versionAfter(tx`UPDATE abuse_rules SET pattern = 'b' WHERE id = ${id}`)).toBe(2);
      expect(
        await versionAfter(
          tx`UPDATE abuse_rules SET applies_to = '{bio,nickname}' WHERE id = ${id}`,
        ),
      ).toBe(3);
      expect(
        await versionAfter(tx`UPDATE abuse_rules SET action = 'warn_receiver' WHERE id = ${id}`),
      ).toBe(4);
      expect(
        await versionAfter(tx`UPDATE abuse_rules SET threshold = '{"a": 1}' WHERE id = ${id}`),
      ).toBe(5);
      expect(await versionAfter(tx`UPDATE abuse_rules SET locales = '{fr}' WHERE id = ${id}`)).toBe(
        6,
      );
      expect(
        await versionAfter(tx`UPDATE abuse_rules SET is_active = false WHERE id = ${id}`),
      ).toBe(7);
      expect(await versionAfter(tx`UPDATE abuse_rules SET name = 'Renamed' WHERE id = ${id}`)).toBe(
        8,
      );
      // No change to what it reads: same version, and a version cannot be set by hand.
      expect(
        await versionAfter(tx`UPDATE abuse_rules SET pattern = pattern WHERE id = ${id}`),
      ).toBe(8);
      expect(await versionAfter(tx`UPDATE abuse_rules SET version = 99 WHERE id = ${id}`)).toBe(8);
    });
  });

  test('rule 30: auto_restrict is refused on keyword and regex rules', async () => {
    await rolledBack(async (tx) => {
      const insert = (key: string, kind: string, pattern: string | null) =>
        sqlState(() =>
          tx.savepoint(
            (sp) => sp`INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
                       VALUES (${key}, ${kind}::rule_kind_t, ${pattern}, '{report}', 'auto_restrict')`,
          ),
        );
      expect(await insert('test.0098_kw', 'keyword', 'a')).toBe('23514');
      expect(await insert('test.0098_rx', 'regex', 'a')).toBe('23514');
      expect(await insert('test.0098_vel', 'velocity', null)).toBe('ok');
      expect(await insert('test.0098_cls', 'classifier', null)).toBe('ok');
    });
    const [constraint] = await owner<{ validated: boolean }[]>`
      SELECT convalidated AS validated FROM pg_constraint
       WHERE conname = 'ck_abuse_rules_auto_restrict'`;
    expect(constraint).toEqual({ validated: true });
  });

  test('rule 29: no more than abuse_rules.max_active_regex_per_surface active regex rules on a surface', async () => {
    const [key] = await owner<
      { value: number; is_public: boolean; group_key: string; min: number; max: number }[]
    >`
      SELECT value, is_public, group_key, min_value::float8 AS min, max_value::float8 AS max
        FROM remote_config WHERE key = 'abuse_rules.max_active_regex_per_surface'`;
    expect(key).toEqual({ value: 5, is_public: false, group_key: 'safety', min: 1, max: 10 });
    // `report` has no seeded regex rule; the cap is set to 2 for the test.
    await withRemoteConfigForTest({ 'abuse_rules.max_active_regex_per_surface': 2 }, () =>
      rolledBack(async (tx) => {
        const add = (key: string, active: boolean) =>
          sqlState(() =>
            tx.savepoint(
              (sp) => sp`INSERT INTO abuse_rules (key, kind, pattern, applies_to, action, is_active)
                         VALUES (${key}, 'regex', 'a', '{report}', 'flag', ${active})`,
            ),
          );
        expect(await add('test.0098_cap1', true)).toBe('ok');
        expect(await add('test.0098_cap2', true)).toBe('ok');
        expect(await add('test.0098_cap3', true)).toBe('23514');
        // Inactive rules and other kinds do not count; making one active past the cap is refused.
        expect(await add('test.0098_cap4', false)).toBe('ok');
        expect(
          await sqlState(() =>
            tx.savepoint(
              (sp) => sp`INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
                         VALUES ('test.0098_cap5', 'keyword', 'a', '{report}', 'flag')`,
            ),
          ),
        ).toBe('ok');
        expect(
          await sqlState(() =>
            tx.savepoint(
              (sp) => sp`UPDATE abuse_rules SET is_active = true WHERE key = ${'test.0098_cap4'}`,
            ),
          ),
        ).toBe('23514');
        expect(
          await sqlState(() =>
            tx.savepoint(
              (sp) => sp`UPDATE abuse_rules SET is_active = false WHERE key = ${'test.0098_cap1'}`,
            ),
          ),
        ).toBe('ok');
        expect(
          await sqlState(() =>
            tx.savepoint(
              (sp) => sp`UPDATE abuse_rules SET is_active = true WHERE key = ${'test.0098_cap4'}`,
            ),
          ),
        ).toBe('ok');
      }),
    );
  });

  test('rule 31: failures and hits have no column for text, and a failure names a known reason', async () => {
    const columns = await owner<{ table: string; column: string; type: string }[]>`
      SELECT table_name AS table, column_name AS column, data_type AS type
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('abuse_rule_failures', 'abuse_rule_hits')
       ORDER BY table_name, ordinal_position`;
    expect(columns.map((c) => `${c.table}.${c.column}:${c.type}`)).toEqual([
      'abuse_rule_failures.id:bigint',
      'abuse_rule_failures.rule_id:uuid',
      'abuse_rule_failures.rule_version:integer',
      'abuse_rule_failures.surface:text',
      'abuse_rule_failures.reason:text',
      'abuse_rule_failures.created_at:timestamp with time zone',
      'abuse_rule_hits.id:bigint',
      'abuse_rule_hits.rule_id:uuid',
      'abuse_rule_hits.user_id:uuid',
      'abuse_rule_hits.surface:text',
      'abuse_rule_hits.subject_ref:uuid',
      'abuse_rule_hits.action_taken:USER-DEFINED',
      'abuse_rule_hits.created_at:timestamp with time zone',
      // 0214 (P-0680, TRX-460): the worker's stamp; still no text.
      'abuse_rule_hits.restriction_handled_at:timestamp with time zone',
      'abuse_rule_hits.restriction_id:uuid',
    ]);
    await rolledBack(async (tx) => {
      const [rule] = await tx<
        { id: string }[]
      >`SELECT id FROM abuse_rules WHERE key = 'contact_details'`;
      const failure = (reason: string) =>
        sqlState(() =>
          tx.savepoint(
            (sp) => sp`INSERT INTO abuse_rule_failures (rule_id, rule_version, surface, reason)
                       VALUES (${rule!.id}, 1, 'bio', ${reason})`,
          ),
        );
      for (const reason of ['compile', 'complexity', 'timeout', 'threshold', 'capacity']) {
        expect(await failure(reason)).toBe('ok');
      }
      expect(await failure('call me on 0803')).toBe('23514');
    });
  });

  test('rule 31: the member API can record a failure', async () => {
    const [row] = await owner<{ insert: boolean }[]>`
      SELECT has_table_privilege('app_api', 'abuse_rule_failures', 'INSERT') AS insert`;
    expect(row!.insert).toBe(true);
  });

  test('rule 32: the contact-detail rule covers nicknames, names, bios, job titles, group names and DM notes', async () => {
    const [rule] = await owner<{ applies_to: string[]; action: string; is_active: boolean }[]>`
      SELECT applies_to, action::text AS action, is_active FROM abuse_rules WHERE key = 'contact_details'`;
    expect(rule!.is_active).toBe(true);
    expect(rule!.action).toBe('block_inline');
    for (const surface of ['nickname', 'first_name', 'bio', 'job_title', 'group_name', 'dm_note']) {
      expect(rule!.applies_to).toContain(surface);
    }
  });

  test('rule 33: trust.signal_weights is server-only and weighs every signal', async () => {
    const [row] = await owner<
      {
        value: Record<string, unknown>;
        is_public: boolean;
        group_key: string;
        value_type: string;
      }[]
    >`SELECT value, is_public, group_key, value_type FROM remote_config WHERE key = 'trust.signal_weights'`;
    expect(row!.is_public).toBe(false);
    expect(row!.group_key).toBe('safety');
    expect(row!.value_type).toBe('json');
    expect(Object.keys(row!.value).sort()).toEqual([...TRUST_SIGNAL_KINDS].sort());
    for (const weight of Object.values(row!.value)) expect(typeof weight).toBe('number');
  });

  test('rule 33: TRUST_SIGNAL_KINDS is the table CHECK list', async () => {
    const [row] = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'trust_signals'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%signal%'`;
    const listed = [...row!.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(listed).toEqual([...TRUST_SIGNAL_KINDS]);
  });

  test('rule 33: the member API writes trust signals but cannot read, change or delete them', async () => {
    const privileges = await owner<{ role: string; privilege: string; granted: boolean }[]>`
      SELECT r.role, p.privilege, has_table_privilege(r.role, 'trust_signals', p.privilege) AS granted
        FROM (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(privilege)
       ORDER BY 1, 2`;
    expect(privileges.filter((p) => !p.granted).map((p) => `${p.role}:${p.privilege}`)).toEqual([
      'app_api:DELETE',
      'app_api:SELECT',
      'app_api:UPDATE',
    ]);

    const sourceRef = crypto.randomUUID();
    await withMemberTx(member, userId, (tx) =>
      recordTrustSignal(tx, { userId, signal: 'money_report', sourceRef }),
    );
    const written = await worker.sql<{ signal: string; weight: number; source_ref: string }[]>`
      SELECT signal, weight, source_ref::text FROM trust_signals WHERE user_id = ${userId}::uuid`;
    const [weight] = await owner<{ w: number }[]>`
      SELECT (value ->> 'money_report')::real AS w FROM remote_config WHERE key = 'trust.signal_weights'`;
    expect([...written]).toEqual([
      { signal: 'money_report', weight: weight!.w, source_ref: sourceRef },
    ]);

    expect(
      await sqlState(() =>
        withMemberTx(member, userId, (tx) =>
          tx.execute(sql`SELECT weight FROM trust_signals WHERE user_id = ${userId}::uuid`),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(() =>
        withMemberTx(member, userId, (tx) =>
          tx.execute(sql`DELETE FROM trust_signals WHERE user_id = ${userId}::uuid`),
        ),
      ),
    ).toBe('42501');
  });

  /** The weights as seeded, to change one key of them through `withRemoteConfigForTest`. */
  const seededWeights = async () => {
    const [row] = await owner<{ value: Record<string, number> }[]>`
      SELECT value FROM remote_config WHERE key = 'trust.signal_weights'`;
    return row!.value;
  };

  test('rule 33: the weight written is the configured one, read in the same statement', async () => {
    const weights = { ...(await seededWeights()), scam_report: 2.5 };
    await withRemoteConfigForTest({ 'trust.signal_weights': weights }, () =>
      withMemberTx(member, userId, (tx) =>
        recordTrustSignal(tx, { userId, signal: 'scam_report' }),
      ),
    );
    const rows = await worker.sql<{ weight: number }[]>`
      SELECT weight FROM trust_signals WHERE user_id = ${userId}::uuid AND signal = 'scam_report'`;
    expect(rows.map((row) => row.weight)).toEqual([2.5]);
  });

  test('rule 33: no weight configured for a signal writes nothing', async () => {
    const { sim_swap: _dropped, ...weights } = await seededWeights();
    await withRemoteConfigForTest({ 'trust.signal_weights': weights }, async () => {
      await expect(
        withMemberTx(member, userId, (tx) => recordTrustSignal(tx, { userId, signal: 'sim_swap' })),
      ).rejects.toBeInstanceOf(TrustSignalWeightMissing);
    });
    const [row] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM trust_signals WHERE user_id = ${userId}::uuid AND signal = 'sim_swap'`;
    expect(row!.n).toBe(0);
    const [config] = await owner<{ has: boolean }[]>`
      SELECT value ? 'sim_swap' AS has FROM remote_config WHERE key = 'trust.signal_weights'`;
    expect(config!.has).toBe(true);
  });
});
