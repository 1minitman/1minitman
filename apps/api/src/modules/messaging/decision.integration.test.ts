import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { postgresMatchReader } from '../discovery';
import type { AbuseRuleEvaluator } from '../member-identity';
import { chatMediaSigning, createIntroService, type IntroPresence } from './index';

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
  /** Each member's `chat.full`, `chat.open_conversations` (null: unlimited) and `chat.skip_intro`. */
  const plans = new Map<string, { full: boolean; open: number | null; skip?: boolean }>();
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
          'chat.skip_intro': plan.skip ?? true,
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
      signMedia: chatMediaSigning(undefined),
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

  test('rule 5: blind: the first keep waits with no frame; both keep opens the conversation and tells both', async () => {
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

  test('rule 6: one moves on: the match ends for both, with the cooldown both ways', async () => {
    frames.length = 0;
    const i = await intro();
    await service().decide(i.a, i.id, 'keep');
    expect(await service().decide(i.b, i.id, 'move_on')).toEqual({ outcome: 'moved_on' });
    // P-1032: only the mover (b) is told moved_on; a, who kept, is sent what an expiry sends.
    expect(frames.map((f) => [f.userId, f.data.outcome])).toEqual([
      [i.a, 'expired'],
      [i.b, 'moved_on'],
    ]);
    const [cool] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pair_cooldowns WHERE user_id IN (${i.a}::uuid, ${i.b}::uuid)`);
    expect(cool!.n).toBe(2);
  });

  test('P-1032: the first to move on settles it; the member who had not chosen is sent and reads what an expiry leaves, the mover moved_on', async () => {
    frames.length = 0;
    const i = await intro();
    for (const [k, id] of [i.a, i.b].entries()) {
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${id}::uuid, ${`Dec${k}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    }
    expect(await service().decide(i.a, i.id, 'move_on')).toEqual({ outcome: 'moved_on' });
    // The frame: moved_on to the mover, expired (intro.expire's outcome) to the other.
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual([
      [i.a, 'intro.decided', { intro_session_id: i.id, match_id: i.matchId, outcome: 'moved_on' }],
      [i.b, 'intro.decided', { intro_session_id: i.id, match_id: i.matchId, outcome: 'expired' }],
    ]);
    // GET /v1/matches/{id}: intro_expired and the intro expired for the other; moved_on for the mover.
    const reader = postgresMatchReader(database);
    expect(await reader.match(i.b, i.matchId)).toMatchObject({
      status: 'intro_expired',
      introStatus: 'expired',
    });
    expect(await reader.match(i.a, i.matchId)).toMatchObject({
      status: 'moved_on',
      introStatus: 'decided',
    });
    // The intro reads: the other is answered as for an expired intro; the stored rows are unchanged.
    expect(await refusal(service().open(i.b, i.id))).toBe('expired');
    expect(await refusal(service().decide(i.b, i.id, 'keep'))).toBe('not_found');
    expect(await refusal(service().skip(i.b, i.id))).toBe('not_found');
    expect(await refusal(service().open(i.a, i.id))).toBe('already_decided');
    const [stored] = await admin.db.execute<{ status: string; outcome: string; match: string }>(sql`
      SELECT s.status::text AS status, s.outcome, m.status::text AS match
        FROM intro_sessions s JOIN matches m ON m.id = s.match_id WHERE s.id = ${i.id}::uuid`);
    expect({ ...stored }).toEqual({ status: 'decided', outcome: 'moved_on', match: 'moved_on' });
    // A repeat by the mover tells each the same again.
    frames.length = 0;
    expect(await service().decide(i.a, i.id, 'move_on')).toEqual({ outcome: 'moved_on' });
    expect(frames.map((f) => f.data.outcome)).toEqual(['moved_on', 'expired']);
  });

  test('P-1032: one keeps, the other then moves on: the keeper is sent and reads what an expiry leaves, the mover moved_on', async () => {
    frames.length = 0;
    const i = await intro();
    for (const [k, id] of [i.a, i.b].entries()) {
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${id}::uuid, ${`Kep${k}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    }
    expect(await service().decide(i.a, i.id, 'keep')).toEqual({ outcome: 'waiting' });
    expect(await service().decide(i.b, i.id, 'move_on')).toEqual({ outcome: 'moved_on' });
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual([
      [i.a, 'intro.decided', { intro_session_id: i.id, match_id: i.matchId, outcome: 'expired' }],
      [i.b, 'intro.decided', { intro_session_id: i.id, match_id: i.matchId, outcome: 'moved_on' }],
    ]);
    const reader = postgresMatchReader(database);
    expect(await reader.match(i.a, i.matchId)).toMatchObject({
      status: 'intro_expired',
      introStatus: 'expired',
    });
    expect(await reader.match(i.b, i.matchId)).toMatchObject({
      status: 'moved_on',
      introStatus: 'decided',
    });
    // The keeper's open, decide and skip answer as after an expiry; nothing more is sent.
    frames.length = 0;
    expect(await refusal(service().open(i.a, i.id))).toBe('expired');
    expect(await refusal(service().decide(i.a, i.id, 'keep'))).toBe('not_found');
    expect(await refusal(service().skip(i.a, i.id))).toBe('not_found');
    expect(frames).toEqual([]);
    expect(await refusal(service().open(i.b, i.id))).toBe('already_decided');
  });

  test('rule 7: a Free member’s keep is saved; after both keep they are offered Premium (403 entitlement)', async () => {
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

  test('rule 9: Gold past the day’s soft cap of new conversations gets the fair-use notice; Premium never', async () => {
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
        // The skip carries the same notice (TRX-001).
        const goldSkip = await intro('waiting');
        plans.set(goldSkip.a, { full: true, open: null });
        expect((await service().skip(goldSkip.a, goldSkip.id)).notice).toEqual({
          key: 'chat.fair_use',
        });
        const premiumSkip = await intro('waiting');
        expect((await service().skip(premiumSkip.a, premiumSkip.id)).notice).toBeUndefined();
      } finally {
        await admin.db.execute(sql`
          UPDATE remote_config SET value = '100'::jsonb WHERE key = 'chat.gold_new_conversations_daily_soft_cap'`);
      }
    }, adminUrl);
  });

  test('rule 9 boundaries: at a cap of 1 the first new conversation of the UTC day has no notice and the second has; yesterday’s do not count; a huge cap never notices; the chat always opens', async () => {
    /** Another conversation of `member`'s, joined at `joinedAt`. */
    const joined = async (member: string, joinedAt: ReturnType<typeof sql>) => {
      const other = await user();
      const [a, b] = [member, other].sort() as [string, string];
      const [c] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO conversations (kind, user_a, user_b, state)
        VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, 'open') RETURNING id::text AS id`);
      await admin.db.execute(sql`
        INSERT INTO conversation_participants (conversation_id, user_id, joined_at)
        VALUES (${c!.id}::uuid, ${member}::uuid, ${joinedAt}), (${c!.id}::uuid, ${other}::uuid, now())`);
    };
    const keepBoth = async (gold: { a: string; b: string; id: string }) => {
      plans.set(gold.b, { full: true, open: null });
      await service().decide(gold.a, gold.id, 'keep');
      const decided = await service().decide(gold.b, gold.id, 'keep');
      expect(decided).toMatchObject({ outcome: 'both_keep' });
      expect(decided.conversation_id).toBeDefined();
      return decided.notice;
    };
    const midnight = sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    const setCap = (cap: number) =>
      admin.db.execute(sql`
        UPDATE remote_config SET value = ${JSON.stringify(cap)}::jsonb
         WHERE key = 'chat.gold_new_conversations_daily_soft_cap'`);
    await withSharedTablesLock(async () => {
      await setCap(1);
      try {
        // The first today: at the cap, not past it.
        expect(await keepBoth(await intro())).toBeUndefined();
        // One more joined a microsecond before UTC midnight: yesterday's, not counted.
        const late = await intro();
        await joined(late.b, sql`${midnight} - interval '1 microsecond'`);
        expect(await keepBoth(late)).toBeUndefined();
        // One more joined at UTC midnight: today's, so this is the second, past the cap.
        const second = await intro();
        await joined(second.b, midnight);
        expect(await keepBoth(second)).toEqual({ key: 'chat.fair_use' });
        await setCap(1_000_000);
        const huge = await intro();
        await joined(huge.b, sql`now()`);
        await joined(huge.b, sql`now()`);
        expect(await keepBoth(huge)).toBeUndefined();
      } finally {
        await setCap(100);
      }
    }, adminUrl);
  });

  const slots = async (conversationId: string) =>
    admin.db.execute<{ user_id: string; holds_slot: boolean }>(sql`
      SELECT user_id::text AS user_id, holds_slot FROM conversation_participants
       WHERE conversation_id = ${conversationId}::uuid ORDER BY user_id`);
  const settled = async (sessionId: string) => {
    const [row] = await admin.db.execute<{
      status: string;
      outcome: string | null;
      skipped_by: string | null;
      convs: number;
    }>(sql`
      SELECT s.status::text AS status, s.outcome, s.skipped_by::text AS skipped_by,
             (SELECT count(*)::int FROM conversations c WHERE c.intro_session_id = s.id) AS convs
        FROM intro_sessions s WHERE s.id = ${sessionId}::uuid`);
    return row!;
  };

  test('skip (rule 10): straight to chat; the skipper takes a slot, the other on first reply; both told', async () => {
    frames.length = 0;
    const i = await intro('running');
    await message(i.id, i.a);
    const skipped = await service().skip(i.b, i.id);
    expect(skipped.outcome).toBe('skipped_to_chat');
    expect(skipped.notice).toBeUndefined();
    const [conv] = await admin.db.execute<{ opened_via: string; state: string }>(sql`
      SELECT opened_via, state::text AS state FROM conversations WHERE id = ${skipped.conversation_id}::uuid`);
    expect(conv).toEqual({ opened_via: 'skip_intro', state: 'open' });
    expect([...(await slots(skipped.conversation_id))]).toEqual(
      [i.a, i.b].sort().map((user_id) => ({ user_id, holds_slot: user_id === i.b })),
    );
    expect(await settled(i.id)).toEqual({
      status: 'decided',
      outcome: 'skipped_to_chat',
      skipped_by: i.b,
      convs: 1,
    });
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual(
      [i.a, i.b].map((userId) => [
        userId,
        'intro.decided',
        {
          intro_session_id: i.id,
          match_id: i.matchId,
          outcome: 'skipped_to_chat',
          conversation_id: skipped.conversation_id,
        },
      ]),
    );
    // The intro messages are kept, as on both keep.
    const [kept] = await admin.db.execute<{ kept: boolean }>(sql`
      SELECT bool_and(kept) AS kept FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
    expect(kept!.kept).toBe(true);
    // Once skipped it is decided: a second skip is 409, and a decision finds no intro to decide.
    expect(await refusal(service().skip(i.a, i.id))).toBe('already_decided');
    expect(await refusal(service().decide(i.a, i.id, 'keep'))).toBe('not_found');
  });

  test('skip needs chat.skip_intro (403 entitlement) and a free slot (403 conversation_limit); nothing is written', async () => {
    const free = await intro('ended');
    plans.set(free.a, { full: false, open: 0, skip: false });
    const full = await intro('running');
    plans.set(full.a, { full: true, open: 0 });
    try {
      expect(await refusal(service().skip(free.a, free.id))).toBe('entitlement');
      expect(await refusal(service().skip(full.a, full.id))).toBe('conversation_limit');
      for (const id of [free.id, full.id]) {
        const row = await settled(id);
        expect(row.convs).toBe(0);
        expect(row.skipped_by).toBeNull();
        expect(row.status).not.toBe('decided');
      }
    } finally {
      plans.delete(free.a);
      plans.delete(full.a);
    }
  });

  test('skip is refused as an intro no longer there: expired, past decide_by, blocked, unmatched or not mine', async () => {
    const expired = await intro();
    await admin.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired' WHERE id = ${expired.id}::uuid`);
    const lapsed = await intro('ended', -1);
    const late = await intro('waiting');
    await admin.db.execute(sql`
      UPDATE intro_sessions SET expires_at = now() - interval '1 minute' WHERE id = ${late.id}::uuid`);
    const blocked = await intro('waiting');
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.b}::uuid, ${blocked.a}::uuid, 'chat_actions')`);
    const unmatched = await intro('waiting');
    await admin.db.execute(sql`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${unmatched.a}::uuid
       WHERE id = ${unmatched.matchId}::uuid`);
    for (const i of [expired, lapsed, late, blocked, unmatched]) {
      expect(await refusal(service().skip(i.a, i.id))).toBe('not_found');
      expect((await settled(i.id)).convs).toBe(0);
    }
    const mine = await intro('waiting');
    expect(await refusal(service().skip(await user(), mine.id))).toBe('not_found');
  });

  test('rule 17: skip is 409 when the pair already has a live thread (one per pair)', async () => {
    const i = await intro('waiting');
    await admin.db.execute(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state)
      VALUES ('match', ${i.a}::uuid, ${i.b}::uuid, ${i.matchId}::uuid, 'open')`);
    expect(await refusal(service().skip(i.a, i.id))).toBe('already_decided');
    expect((await settled(i.id)).skipped_by).toBeNull();
  });
});
