import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// MOD-09 API gate (P-0637, TRX-421) on PostgreSQL, the proofs that live in the database:
// - rules 2 and 13: the seeded report reasons give harass and minor 60 minutes at severity 5 (and
//   need a human within the hour), offline 24 hours, and every other reason 24 hours;
// - rule 4: a report's frozen evidence is a copy: the pair's conversation closing and its messages
//   going, and a block, leave it as written;
// - the evidence isolation [plan §10]: the admin login cannot read a message's body at all.
// Writes happen in an owner transaction that is rolled back.

const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  admin: process.env.ADMIN_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
  await admin.end();
});

class Rollback extends Error {}

const rolledBack = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  try {
    await owner.begin(async (tx) => {
      out = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
};

describe.skipIf(!ready)('MOD-09 API gate on PostgreSQL (P-0637)', () => {
  test('rules 2 and 13: the seeded reasons: harass and minor are due in 60 minutes at severity 5, offline and the rest in 24 hours', async () => {
    const rows = await owner<
      { key: string; severity: number; sla_minutes: number; human_within_1h: boolean }[]
    >`SELECT key, severity, sla_minutes, human_within_1h FROM report_reasons ORDER BY key`;
    const byKey = Object.fromEntries(rows.map((r) => [r.key, { ...r, key: undefined }]));
    expect(byKey.harass).toEqual({
      key: undefined,
      severity: 5,
      sla_minutes: 60,
      human_within_1h: true,
    });
    expect(byKey.minor).toEqual({
      key: undefined,
      severity: 5,
      sla_minutes: 60,
      human_within_1h: true,
    });
    expect(byKey.offline).toMatchObject({ sla_minutes: 1440, human_within_1h: false });
    // Rule 13: nothing outranks a possible minor or a threat.
    expect(Math.max(...rows.map((r) => r.severity))).toBe(5);
    for (const r of rows.filter((r) => !['harass', 'minor'].includes(r.key))) {
      expect({ key: r.key, sla: r.sla_minutes, urgent: r.human_within_1h }).toEqual({
        key: r.key,
        sla: 1440,
        urgent: false,
      });
      expect(r.severity).toBeLessThan(5);
    }
  });

  test('rule 4: frozen evidence outlives its conversation, its messages and a block of the pair', async () => {
    const seen = await rolledBack(async (tx) => {
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()].sort();
      for (const id of [a!, b!]) {
        await tx`INSERT INTO users (id, email, first_name)
                 VALUES (${id}, ${`g0637-${id}@example.invalid`}, 'Synthetic')`;
      }
      const [conversation] = await tx<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, state)
        VALUES ('direct_spec', ${a!}, ${b!}, 'open') RETURNING id::text AS id`;
      const [report] = await tx<{ id: string }[]>`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             severity, sla_due_at)
        VALUES (${a!}, ${b!}, 'user', 'chat_actions', 'harass', 5, now() + interval '1 hour')
        RETURNING id::text AS id`;
      const snapshot = {
        messages: [{ id: crypto.randomUUID(), from: 'reported', kind: 'text', body: 'Synthetic' }],
      };
      const [evidence] = await tx<{ id: string }[]>`
        INSERT INTO report_evidence (report_id, kind, conversation_id, snapshot)
        VALUES (${report!.id}, 'message_snapshot', ${conversation!.id}, ${tx.json(snapshot)})
        RETURNING id::text AS id`;
      const before = await tx<{ snapshot: unknown }[]>`
        SELECT snapshot FROM report_evidence WHERE id = ${evidence!.id}`;
      // The unmatch's end state (the conversation and its messages gone) and a block.
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface)
               VALUES (${a!}, ${b!}, 'chat_actions')`;
      await tx`DELETE FROM conversations WHERE id = ${conversation!.id}`;
      const after = await tx<{ snapshot: unknown; conversation_id: string }[]>`
        SELECT snapshot, conversation_id::text AS conversation_id FROM report_evidence
         WHERE id = ${evidence!.id}`;
      return { before: before[0]?.snapshot, after: after[0], conversation: conversation!.id };
    });
    expect(seen.after).toEqual({ snapshot: seen.before, conversation_id: seen.conversation });
  });

  test('evidence isolation: the admin login cannot select a message body (42501)', async () => {
    const code = await admin`SELECT body FROM messages LIMIT 1`.then(
      () => 'ok',
      (reason: { code?: string }) => reason.code ?? String(reason),
    );
    expect(code).toBe('42501');
  });
});
