import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  liveKinds,
  recomputedStatus,
  settleAccountStatus,
  unhideProfile,
} from './account-sanctions';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import { withWorkerTx } from './transactions';

// The shared account-sanction rules (P-0401, P-0403; TRX-214, TRX-217).

describe('recomputedStatus (MOD-05 rules 9–12, 14)', () => {
  test('the most severe live sanction, else active', () => {
    expect(recomputedStatus('active', ['restricted'])).toBe('restricted');
    expect(recomputedStatus('restricted', ['restricted', 'suspended'])).toBe('suspended');
    expect(recomputedStatus('suspended', [])).toBe('active');
    expect(recomputedStatus('active', ['banned'])).toBe('banned');
  });

  test('only the unban path changes a ban; other statuses never change', () => {
    expect(recomputedStatus('banned', [])).toBe('banned');
    expect(recomputedStatus('banned', [], { liftingBan: true })).toBe('active');
    expect(recomputedStatus('banned', ['restricted'], { liftingBan: true })).toBe('restricted');
    for (const status of ['onboarding', 'deletion_pending', 'deleted'] as const) {
      expect(recomputedStatus(status, ['suspended'], { liftingBan: true })).toBe(status);
    }
  });
});

const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

describe.skipIf(!ready)('the account helpers on PostgreSQL', () => {
  let worker: Database;
  let memberId = '';
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(async () => {
    worker = createDatabase({ url: url ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const [member] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status)
      VALUES (${`acct.${run}@example.test`}, 'Synthetic', 'Member', 'suspended')
      RETURNING id`;
    memberId = member!.id;
    await worker.sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            is_hidden, hidden_reason)
      VALUES (${memberId}, 'Acct', DATE '1995-01-01', 'woman', 'men', 'long_term',
              true, 'suspended')`;
  });

  afterAll(async () => {
    await worker.sql`DELETE FROM users WHERE id = ${memberId}`;
    await worker.close();
  });

  test('live kinds, the settled status, and an unhide of one reason only', async () => {
    // One live restriction, and a suspension past its end the expiry job has not lifted yet.
    await worker.sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
      VALUES (${memberId}, 'restricted', 'moderator', 'harassment', now() + interval '1 day')`;
    await worker.sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at)
      VALUES (${memberId}, 'suspended', 'moderator', 'harassment', now() - interval '2 days',
              now() - interval '1 hour')`;
    const result = await withWorkerTx(worker, async (tx) => {
      const kinds = await liveKinds(tx, memberId);
      const status = await settleAccountStatus(tx, memberId, 'suspended');
      const unchanged = await settleAccountStatus(tx, memberId, 'restricted');
      await unhideProfile(tx, memberId, 'banned');
      const [still] = await tx.execute<{ hidden_reason: string | null }>(sql`
        SELECT hidden_reason FROM profiles WHERE user_id = ${memberId}::uuid`);
      await unhideProfile(tx, memberId, 'suspended');
      const [shown] = await tx.execute<{ is_hidden: boolean }>(sql`
        SELECT is_hidden FROM profiles WHERE user_id = ${memberId}::uuid`);
      return { kinds, status, unchanged, still: still!.hidden_reason, shown: shown!.is_hidden };
    });
    // The suspension has ended: only the restriction is live.
    expect(result).toEqual({
      kinds: ['restricted'],
      status: 'restricted',
      unchanged: 'restricted',
      still: 'suspended',
      shown: false,
    });
    const [user] = await worker.sql<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${memberId}`;
    expect(user!.status).toBe('restricted');
  });
});
