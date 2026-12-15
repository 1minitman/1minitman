import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0105_report_subject_erasure.sql (MOD-09-DB-followup-report-subject-erasure,
// P-0496, TRX-285, GAP-MOD09-39): the deletion of a referenced row now goes through MOD-09's
// three foreign keys the sweep found. A reported member's users row can be deleted and the report
// and its evidence stay with the member erased; a new person report still names its member; an
// admin's removal hands their claimed cases back to the queue; an admin with sanctions cannot be
// deleted (RESTRICT). Every case runs as the owner in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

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
    return (error as { code?: string }).code ?? String(error);
  }
};

const member = async (tx: postgres.TransactionSql) => {
  const id = crypto.randomUUID();
  await tx`INSERT INTO users (id, email, first_name)
           VALUES (${id}, ${`e0105-${id}@example.invalid`}, 'Synthetic')`;
  return id;
};

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0105-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const personReport = async (tx: postgres.TransactionSql, by: string, about: string | null) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                         severity, sla_due_at)
    VALUES (${by}, ${about}, 'user', 'spec_profile', 'harass', 5, now() + interval '1 hour')
    RETURNING id::text`;
  return row!.id;
};

describe.skipIf(!ready)('migration 0105: MOD-09 foreign keys that a deletion can follow', () => {
  test('GAP-MOD09-39: a reported member is erased and the report and its evidence stay', async () => {
    await rolledBack(async (tx) => {
      const [reporter, reported] = [await member(tx), await member(tx)];
      const report = await personReport(tx, reporter, reported);
      await tx`INSERT INTO report_evidence (id, report_id, kind, snapshot)
               VALUES (uuid_v7(), ${report}, 'profile_snapshot', '{"nickname": "x"}')`;
      expect(
        await sqlState(() => tx.savepoint((sp) => sp`DELETE FROM users WHERE id = ${reported}`)),
      ).toBe('ok');
      const [kept] = await tx<{ reported: string | null; subject: string; evidence: number }[]>`
        SELECT reported_user_id::text AS reported, subject_type::text AS subject,
               (SELECT count(*)::int FROM report_evidence e WHERE e.report_id = r.id) AS evidence
          FROM reports r WHERE r.id = ${report}`;
      expect(kept).toEqual({ reported: null, subject: 'user', evidence: 1 });
    });
  });

  test('a new report of a person still names the member (23514), any other subject need not', async () => {
    await rolledBack(async (tx) => {
      const reporter = await member(tx);
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => personReport(sp as postgres.TransactionSql, reporter, null)),
        ),
      ).toBe('23514');
      expect(
        await sqlState(() =>
          tx.savepoint(
            (
              sp,
            ) => sp`INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key,
                                            severity, sla_due_at)
                       VALUES (${reporter}, 'message', ${crypto.randomUUID()}, 'chat_actions', 'harass',
                               5, now() + interval '1 hour')`,
          ),
        ),
      ).toBe('ok');
      const [check] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'reports_check1'`;
      expect(check!.n).toBe(0);
    });
  });

  test('outside erasure, an update cannot take the member off a person report (23514)', async () => {
    await rolledBack(async (tx) => {
      const [reporter, reported] = [await member(tx), await member(tx)];
      const report = await personReport(tx, reporter, reported);
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => sp`UPDATE reports SET reported_user_id = NULL WHERE id = ${report}`),
        ),
      ).toBe('23514');
      // Other updates of a person report are unaffected.
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => sp`UPDATE reports SET status = 'triaged' WHERE id = ${report}`),
        ),
      ).toBe('ok');
    });
  });

  test("an admin's removal hands their claimed case back to the queue", async () => {
    await rolledBack(async (tx) => {
      const [reviewer, subject] = [await admin(tx), await member(tx)];
      const [kase] = await tx<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status,
                                      claimed_by, claimed_at, sla_due_at)
        VALUES ('report', ${subject}, 'reports', ${crypto.randomUUID()}, 'claimed', ${reviewer},
                now(), now() + interval '1 hour')
        RETURNING id::text`;
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => sp`DELETE FROM admin_users WHERE id = ${reviewer}`),
        ),
      ).toBe('ok');
      const [row] = await tx<
        { status: string; claimed_by: string | null; claimed_at: string | null }[]
      >`
        SELECT status::text, claimed_by::text, claimed_at::text FROM moderation_cases WHERE id = ${kase!.id}`;
      expect(row).toEqual({ status: 'queued', claimed_by: null, claimed_at: null });
    });
  });

  test('a claim with no claimer is still refused (23514); only a removed claimer is released', async () => {
    await rolledBack(async (tx) => {
      const subject = await member(tx);
      const [kase] = await tx<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at)
        VALUES ('report', ${subject}, 'reports', ${crypto.randomUUID()}, now() + interval '1 hour')
        RETURNING id::text`;
      expect(
        await sqlState(() =>
          tx.savepoint(
            (sp) => sp`UPDATE moderation_cases SET status = 'claimed', claimed_by = NULL
                        WHERE id = ${kase!.id}`,
          ),
        ),
      ).toBe('23514');
    });
  });

  test('an admin with sanctions cannot be deleted: the ledger keeps who acted (RESTRICT)', async () => {
    await rolledBack(async (tx) => {
      const [acting, target] = [await admin(tx), await member(tx)];
      await tx`INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type,
                                               action, reason_code)
               VALUES ('admin', ${acting}, ${target}, 'user', 'warn', 'harass')`;
      expect(
        await sqlState(() =>
          tx.savepoint((sp) => sp`DELETE FROM admin_users WHERE id = ${acting}`),
        ),
      ).toBe('23503');
      const [fk] = await tx<{ on_delete: string }[]>`
        SELECT confdeltype AS on_delete FROM pg_constraint
         WHERE conname = 'moderation_actions_admin_id_fkey'`;
      expect(fk).toEqual({ on_delete: 'r' });
    });
  });
});
