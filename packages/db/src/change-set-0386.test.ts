import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0386_reason_member_warning_key.sql (P-1483, TRX-1258; GAP-MOD09-103): the
// nullable decision_reasons.member_warning_key, its key-shape CHECK, and its seed (every
// non-permanent sanction reason with a member text, outside the minor category, gets
// `sanction.warning.<…>`; no_breach, minor and permanent_minor stay null; other domains untouched); a second run keeps an admin's change.
// Writes run as the owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0386_reason_member_warning_key.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
/** The value `run` returns, from a transaction that is always rolled back. */
const rolledBack = <T>(run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> =>
  owner
    .begin(async (tx) => {
      throw Object.assign(new Rollback(), { value: await run(tx) });
    })
    .catch((error: unknown) => {
      if (error instanceof Rollback) return (error as Rollback & { value: T }).value;
      throw error;
    }) as Promise<T>;

/** 'ok', or the SQLSTATE it was refused with; in a savepoint, so the transaction goes on. */
const refusal = async (tx: postgres.TransactionSql, statement: string): Promise<string> => {
  try {
    await tx.savepoint((inner) => inner.unsafe(statement));
    return 'ok';
  } catch (error) {
    return String((error as { code?: string }).code);
  }
};

describe.skipIf(!ready)('migration 0386: a warning has its own member text', () => {
  test('the seeded sanction reasons: a warning key each, beside the member text', async () => {
    const rows = await owner<{ code: string; member_warning_key: string | null }[]>`
      SELECT code, member_warning_key FROM decision_reasons
       WHERE domain = 'sanction'
         AND code IN ('money_request', 'money_request_repeat', 'harassment', 'fake_identity',
                      'inappropriate_photos', 'contact_details', 'minor', 'offline_behaviour',
                      'ban_evasion', 'chargeback', 'abuse_rule', 'no_breach', 'permanent_minor')
       ORDER BY code`;
    expect(Object.fromEntries(rows.map((row) => [row.code, row.member_warning_key]))).toEqual({
      abuse_rule: 'sanction.warning.abuse_rule',
      ban_evasion: 'sanction.warning.ban_evasion',
      chargeback: 'sanction.warning.chargeback',
      contact_details: 'sanction.warning.contact_details',
      fake_identity: 'sanction.warning.fake_identity',
      harassment: 'sanction.warning.harassment',
      inappropriate_photos: 'sanction.warning.inappropriate_photos',
      // Its text closes the account: an under-18 member is never warned.
      minor: null,
      // The two money reasons share one member text, and so one warning text.
      money_request: 'sanction.warning.money_request',
      money_request_repeat: 'sanction.warning.money_request',
      // No member text, and never a warning.
      no_breach: null,
      offline_behaviour: 'sanction.warning.offline_behaviour',
      permanent_minor: null,
    });
    // Other domains are not sanctions: nothing set there.
    const [others] = await owner<{ count: number }[]>`
      SELECT count(*)::int AS count FROM decision_reasons
       WHERE domain <> 'sanction' AND member_warning_key IS NOT NULL`;
    expect(others!.count).toBe(0);
  });

  test('nullable, with the key shape of member_message_key', async () => {
    const results = await rolledBack(async (tx) => ({
      nullable: await refusal(
        tx,
        "UPDATE decision_reasons SET member_warning_key = NULL WHERE domain = 'sanction' AND code = 'harassment'",
      ),
      key: await refusal(
        tx,
        "UPDATE decision_reasons SET member_warning_key = 'sanction.warning.custom_1' WHERE domain = 'sanction' AND code = 'harassment'",
      ),
      words: await refusal(
        tx,
        "UPDATE decision_reasons SET member_warning_key = 'Your account is warned' WHERE domain = 'sanction' AND code = 'harassment'",
      ),
      upper: await refusal(
        tx,
        "UPDATE decision_reasons SET member_warning_key = 'Sanction.warning' WHERE domain = 'sanction' AND code = 'harassment'",
      ),
    }));
    // 23514: check_violation.
    expect(results).toEqual({ nullable: 'ok', key: 'ok', words: '23514', upper: '23514' });
  });

  test("a second run keeps an admin's change, a cleared key included", async () => {
    const kept = await rolledBack(async (tx) => {
      await tx`UPDATE decision_reasons SET member_warning_key = 'sanction.warning.custom'
                WHERE domain = 'sanction' AND code = 'harassment'`;
      await tx`UPDATE decision_reasons SET member_warning_key = NULL
                WHERE domain = 'sanction' AND code = 'fake_identity'`;
      await tx.unsafe(MIGRATION);
      return tx<{ code: string; member_warning_key: string | null }[]>`
        SELECT code, member_warning_key FROM decision_reasons
         WHERE domain = 'sanction' AND code IN ('harassment', 'fake_identity', 'chargeback')
         ORDER BY code`;
    });
    expect(kept.map((row) => [row.code, row.member_warning_key])).toEqual([
      ['chargeback', 'sanction.warning.chargeback'],
      // Cleared by an admin: a second run seeds it again, as it cannot tell a cleared key from one
      // never set (the expand step is idempotent, not a history).
      ['fake_identity', 'sanction.warning.fake_identity'],
      ['harassment', 'sanction.warning.custom'],
    ]);
  });
});
