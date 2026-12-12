import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from '../member-identity';
import { createIntroService, type IntroPresence } from './index';

// The intro decision on PostgreSQL as the member (MOD-08-API-04, P-0448, TRX-258; rules 5–7, 9):
// when it may be made, the blind wait, both keep, move on, the Free member's saved intro, refusals
// and Gold's fair-use notice. Frames and entitlements are doubles; every row is this run's own.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error.code;
    throw error;
  }
  return 'resolved';
};

describe.skipIf(!memberUrl || !adminUrl)('the intro decision on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let n = 0;
  const frames: { userId: string; type: string; data: Record<string, unknown> }[] = [];
  /** Each member's `chat.full` and `chat.open_conversations` (null: unlimited). */
  const plans = new Map<string, { full: boolean; open: number | null }>();
  const entitlements: EntitlementResolver = {
    resolve: (id) => {
      const plan = plans.get(id) ?? { full: true, open: 20 };
      return Promise.resolve({
        role: 'CLASSIC',
        plan: 'premium',
        isVerified: true,
        isRestricted: false,
        entitlements: {
          'intro.one_minute': true,
          'chat.full': plan.full,
          'chat.open_conversations': plan.open,
        } as never,
      });
    },
  };
  const abuse: AbuseRuleEvaluator = {
    evaluate: () => Promise.resolve({ matches: [], blocked: false }),
  };
  const presence: IntroPresence = {
    mark: () => Promise.resolve(),
    isPresent: () => Promise.resolve(true),
  };
  const service = () =>
    createIntroService({
      database,
      entitlements,
      abuse,
      presence,
      publish: (userId, frame) => {
        frames.push({ userId, ...frame });
        return Promise.resolve();
      },
      logger: createLogger('error'),
    });

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`dec.${run}.%`}`);
    }, adminUrl);
    await database.close();
    await admin.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`dec.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  /**
   * A pair whose intro is `live` (its time run out unless `running`), `ended`, `waiting` or
   * untimed; `decideIn` minutes sets decide_by.
   */
  const intro = async (
    shape: 'ended' | 'timed_out' | 'running' | 'waiting' | 'untimed' = 'ended',
    decideIn = 60,
  ) => {
    const [a, b] = [await user(), await user()].sort() as [string, string];
    const [match] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day') RETURNING id::text AS id`);
    const status = shape === 'ended' ? 'ended' : shape === 'waiting' ? 'waiting' : 'live';
    const started = shape !== 'waiting';
    const untimed = shape === 'untimed';
    const startedAt =
      shape === 'running' ? sql`now() - interval '10 seconds'` : sql`now() - interval '2 minutes'`;
    const [session] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, a_opened_at, b_opened_at,
                                  started_at, ends_at, duration_s, untimed, decide_by)
      VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid, ${status}::intro_status_t,
              now() + interval '1 day',
              ${started ? sql`now() - interval '3 minutes'` : sql`NULL`},
              ${started ? sql`now() - interval '3 minutes'` : sql`NULL`},
              ${started ? startedAt : sql`NULL`},
              ${started && !untimed ? sql`${startedAt} + interval '60 seconds'` : sql`NULL`}, 60, ${untimed},
              now() + make_interval(mins => ${decideIn}))
      RETURNING id::text AS id`);
    return { a, b, matchId: match!.id, id: session!.id };
  };
  const message = (sessionId: string, userId: string) =>
    admin.db.execute(sql`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, body)
      VALUES (${sessionId}::uuid, ${userId}::uuid, 'text', 'Hello')`);

  test('a decision waits for the intro to end: refused while waiting or running', async () => {
    for (const shape of ['waiting', 'running'] as const) {
      const i = await intro(shape);
      expect(await refusal(service().decide(i.a, i.id, 'keep'))).toBe('intro_not_ended');
    }
    // Time run out but not yet closed by intro.expire: a decision is taken.
    const timedOut = await intro('timed_out');
    expect(await service().decide(timedOut.a, timedOut.id, 'keep')).toEqual({ outcome: 'waiting' });
  });

  test('an untimed intro may be decided once both intro messages are sent', async () => {
    const i = await intro('untimed');
    await message(i.id, i.a);
    expect(await refusal(service().decide(i.a, i.id, 'keep'))).toBe('intro_not_ended');
    await message(i.id, i.b);
    expect(await service().decide(i.a, i.id, 'keep')).toEqual({ outcome: 'waiting' });
  });

  test('blind: the first keep waits with no frame; both keep opens the conversation and tells both', async () => {
    frames.length = 0;
    const i = await intro();
    expect(await service().decide(i.a, i.id, 'keep')).toEqual({ outcome: 'waiting' });
    expect(frames).toEqual([]);
    const kept = await service().decide(i.b, i.id, 'keep');
    expect(kept.outcome).toBe('both_keep');
    expect(kept.conversation_id).toBeDefined();
    expect(kept.notice).toBeUndefined();
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual(
      [i.a, i.b].map((userId) => [
        userId,
        'intro.decided',
        {
          intro_session_id: i.id,
          match_id: i.matchId,
          outcome: 'both_keep',
          conversation_id: kept.conversation_id,
        },
      ]),
    );
    // A repeat returns the stored outcome (rule 5); a keep after a move-on cannot change it.
    expect((await service().decide(i.a, i.id, 'move_on')).outcome).toBe('both_keep');
    // No slot is taken by both keep (coordinator): the first message takes it.
    const [slots] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM conversation_participants
       WHERE conversation_id = ${kept.conversation_id!}::uuid AND holds_slot`);
    expect(slots!.n).toBe(0);
  });

  test('one moves on: the match ends for both, with the cooldown both ways', async () => {
    frames.length = 0;
    const i = await intro();
    await service().decide(i.a, i.id, 'keep');
    expect(await service().decide(i.b, i.id, 'move_on')).toEqual({ outcome: 'moved_on' });
    expect(frames.map((f) => f.data.outcome)).toEqual(['moved_on', 'moved_on']);
    const [cool] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pair_cooldowns WHERE user_id IN (${i.a}::uuid, ${i.b}::uuid)`);
    expect(cool!.n).toBe(2);
  });

  test('a Free member’s keep is saved; after both keep they are offered Premium (403 entitlement)', async () => {
    const i = await intro();
    plans.set(i.b, { full: false, open: 0 });
    try {
      await service().decide(i.a, i.id, 'keep');
      expect(await refusal(service().decide(i.b, i.id, 'keep'))).toBe('entitlement');
      const [conv] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM conversations WHERE intro_session_id = ${i.id}::uuid`);
      expect(conv!.n).toBe(1);
    } finally {
      plans.delete(i.b);
    }
  });

  test('refused as an intro no longer there: expired, past decide_by, blocked, unmatched, or not mine', async () => {
    const expired = await intro();
    await admin.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired' WHERE id = ${expired.id}::uuid`);
    expect(await refusal(service().decide(expired.a, expired.id, 'keep'))).toBe('not_found');
    const lapsed = await intro('ended', -1);
    expect(await refusal(service().decide(lapsed.a, lapsed.id, 'keep'))).toBe('not_found');
    const blocked = await intro();
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.b}::uuid, ${blocked.a}::uuid, 'chat_actions')`);
    expect(await refusal(service().decide(blocked.a, blocked.id, 'keep'))).toBe('not_found');
    const unmatched = await intro();
    await admin.db.execute(sql`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${unmatched.a}::uuid
       WHERE id = ${unmatched.matchId}::uuid`);
    expect(await refusal(service().decide(unmatched.b, unmatched.id, 'keep'))).toBe('not_found');
    const mine = await intro();
    expect(await refusal(service().decide(await user(), mine.id, 'keep'))).toBe('not_found');
  });

  test('Gold past the day’s soft cap of new conversations gets the fair-use notice; Premium never', async () => {
    await withSharedTablesLock(async () => {
      await admin.db.execute(sql`
        UPDATE remote_config SET value = '0'::jsonb WHERE key = 'chat.gold_new_conversations_daily_soft_cap'`);
      try {
        const gold = await intro();
        plans.set(gold.b, { full: true, open: null });
        await service().decide(gold.a, gold.id, 'keep');
        expect((await service().decide(gold.b, gold.id, 'keep')).notice).toEqual({
          key: 'chat.fair_use',
        });
        const premium = await intro();
        await service().decide(premium.a, premium.id, 'keep');
        expect((await service().decide(premium.b, premium.id, 'keep')).notice).toBeUndefined();
      } finally {
        await admin.db.execute(sql`
          UPDATE remote_config SET value = '100'::jsonb WHERE key = 'chat.gold_new_conversations_daily_soft_cap'`);
      }
    }, adminUrl);
  });
});
