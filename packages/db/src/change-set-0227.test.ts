import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';

// Proves migration 0227_block_undo_restores_intro.sql (P-0808, TRX-583, GAP-MOD08-27) on a real
// database: a block's Undo inside its window puts the pair's intro back as it was before the
// block, with no window extended. An unstarted intro returns to waiting while its window lasts; a
// started one returns to ended while its decision deadline lasts; otherwise the match ends
// intro_expired by the system with no cooldown. An Undo after the block was finalized, and an
// intro expired before the block, change nothing. Calls run as the member API with the member
// context; fixtures and reads use the worker login. Every member is synthetic and made here.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('0227 · a block Undo restores the intro (GAP-MOD08-27)', () => {
  let member: Database;
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    if (made.length > 0) {
      await withSharedTablesLock(async () => {
        await worker.db.execute(sql`DELETE FROM reaction_history
                                     WHERE actor_id IN ${made} OR target_id IN ${made}`);
        await worker.db.execute(sql`DELETE FROM conversations
                                     WHERE user_a IN ${made} OR user_b IN ${made}`);
        await worker.db.execute(sql`DELETE FROM users WHERE id IN ${made}`);
      }, urls.worker);
    }
    await member.close();
    await worker.close();
  });

  const one = async <T>(query: Promise<T[]>) => (await query)[0]!;

  const newMember = async () => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`p0808-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG',
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Bu${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };

  /** A matched pair (stored order) with its waiting intro session. */
  const newMatch = async () => {
    const [x, y] = [await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${randomUUID()})`,
    );
    const m = await one(
      worker.db.execute<{ match: string; session: string }>(sql`
        SELECT o_match_id::text AS match, o_intro_session_id::text AS session
          FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${randomUUID()})`),
    );
    return { a, b, match: m.match, session: m.session };
  };

  const block = (actor: string, target: string) =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<{ o_block_id: string }>(sql`
          SELECT o_block_id::text FROM block_member(${actor}::uuid, ${target}::uuid, 'chat_actions', 6)`),
      ),
    ).then((row) => row.o_block_id);
  const unblock = (actor: string, blockId: string) =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<{ o_changed: boolean; o_via: string }>(sql`
          SELECT o_changed, o_via FROM unblock_member(${actor}::uuid, ${blockId}::uuid, 48)`),
      ),
    );

  type Session = {
    status: string;
    outcome: string | null;
    announced: boolean;
    expires_at: string;
    decide_by: string | null;
  };
  const sessionOf = (id: string) =>
    one(
      worker.db.execute<Session>(sql`
        SELECT status::text AS status, outcome, decided_announced_at IS NOT NULL AS announced,
               expires_at::text, decide_by::text
          FROM intro_sessions WHERE id = ${id}::uuid`),
    );
  type Match = {
    status: string;
    ended_reason: string | null;
    ended_by: string | null;
    intro_expires_at: string;
  };
  const matchOf = (id: string) =>
    one(
      worker.db.execute<Match>(sql`
        SELECT status::text AS status, ended_reason, ended_by::text, intro_expires_at::text
          FROM matches WHERE id = ${id}::uuid`),
    );
  const cooldowns = (a: string, b: string) =>
    worker.db
      .execute<{ n: number }>(
        sql`
        SELECT count(*)::int AS n FROM pair_cooldowns
         WHERE (user_id = ${a}::uuid AND other_id = ${b}::uuid)
            OR (user_id = ${b}::uuid AND other_id = ${a}::uuid)`,
      )
      .then((rows) => rows[0]!.n);
  /** The session started `minutesAgo` minutes ago and ran its 60 s; decide_by as given. */
  const started = (id: string, minutesAgo: number, decideBy: 'unset' | 'past' | 'future') =>
    worker.db.execute(sql`
      UPDATE intro_sessions
         SET status = 'ended', a_opened_at = now() - make_interval(mins => ${minutesAgo + 1}),
             b_opened_at = now() - make_interval(mins => ${minutesAgo + 1}),
             started_at = now() - make_interval(mins => ${minutesAgo}),
             ends_at = now() - make_interval(mins => ${minutesAgo}) + interval '60 seconds',
             untimed = false, duration_s = 60,
             decide_by = ${
               decideBy === 'unset'
                 ? sql`NULL`
                 : decideBy === 'past'
                   ? sql`now() - interval '1 minute'`
                   : sql`now() + interval '2 hours'`
             }
       WHERE id = ${id}::uuid`);

  test('an unstarted intro inside its window: back to waiting with the same window; the match stays active', async () => {
    const pair = await newMatch();
    const before = { session: await sessionOf(pair.session), match: await matchOf(pair.match) };
    expect(before.session).toMatchObject({ status: 'waiting', outcome: null });
    const blockId = await block(pair.a, pair.b);
    expect(await sessionOf(pair.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
    // The expiry was announced meanwhile (intro.expire's TRX-256 sweep).
    await worker.db.execute(
      sql`UPDATE intro_sessions SET decided_announced_at = now() WHERE id = ${pair.session}::uuid`,
    );
    expect(await unblock(pair.a, blockId)).toEqual({ o_changed: true, o_via: 'undo_toast' });
    expect(await sessionOf(pair.session)).toEqual({ ...before.session, announced: false });
    expect(await matchOf(pair.match)).toEqual(before.match);
    expect(await cooldowns(pair.a, pair.b)).toBe(0);
  });

  test('an unstarted intro whose window passed during the block: the match ends intro_expired by the system, no cooldown', async () => {
    const pair = await newMatch();
    const blockId = await block(pair.b, pair.a);
    await worker.db.execute(sql`
      UPDATE matches SET intro_expires_at = now() - interval '1 minute' WHERE id = ${pair.match}::uuid`);
    expect(await unblock(pair.b, blockId)).toEqual({ o_changed: true, o_via: 'undo_toast' });
    expect(await sessionOf(pair.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
    expect(await matchOf(pair.match)).toMatchObject({
      status: 'intro_expired',
      ended_reason: 'intro_expired',
      ended_by: null,
    });
    expect(await cooldowns(pair.a, pair.b)).toBe(0);
  });

  test('a started intro: back to ended while its decision deadline lasts (set, or ends_at plus intro.decision_window_hours), else the match ends', async () => {
    // decide_by set and in the future: kept as it was.
    const set = await newMatch();
    await started(set.session, 5, 'future');
    const deadline = (await sessionOf(set.session)).decide_by;
    const one1 = await block(set.a, set.b);
    expect(await sessionOf(set.session)).toMatchObject({ status: 'expired' });
    await unblock(set.a, one1);
    expect(await sessionOf(set.session)).toMatchObject({
      status: 'ended',
      outcome: null,
      decide_by: deadline,
    });
    expect(await matchOf(set.match)).toMatchObject({ status: 'active' });
    // A live intro blocked before its end: decide_by comes from ends_at and the window (24 h).
    const unset = await newMatch();
    await started(unset.session, 5, 'unset');
    const two = await block(unset.a, unset.b);
    await unblock(unset.a, two);
    const [expected] = await worker.db.execute<{ at: string }>(sql`
      SELECT (ends_at + interval '24 hours')::text AS at FROM intro_sessions WHERE id = ${unset.session}::uuid`);
    expect(await sessionOf(unset.session)).toMatchObject({
      status: 'ended',
      decide_by: expected!.at,
    });
    // The decision deadline passed: the match ends intro_expired.
    const lapsed = await newMatch();
    await started(lapsed.session, 5, 'past');
    const three = await block(lapsed.b, lapsed.a);
    await unblock(lapsed.b, three);
    expect(await sessionOf(lapsed.session)).toMatchObject({ status: 'expired' });
    expect(await matchOf(lapsed.match)).toMatchObject({
      status: 'intro_expired',
      ended_reason: 'intro_expired',
    });
  });

  test('after a full finalize, and for an intro expired before the block, an Undo changes nothing', async () => {
    // Finalized: the block's irreversible effects stand; the intro stays expired.
    const done = await newMatch();
    const blockId = await block(done.a, done.b);
    await worker.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '1 second' WHERE id = ${blockId}::uuid`,
    );
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`SELECT * FROM finalize_block(${blockId}::uuid)`),
    );
    expect(await unblock(done.a, blockId)).toEqual({ o_changed: true, o_via: 'blocked_list' });
    expect(await sessionOf(done.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
    expect(await matchOf(done.match)).toMatchObject({ status: 'blocked', ended_reason: 'block' });
    // Undo again: unchanged.
    expect(await unblock(done.a, blockId)).toEqual({ o_changed: false, o_via: 'blocked_list' });
    // Expired before the block (here by hand, as a lapse would): the block's trigger leaves it
    // alone, so its last change predates the block and the Undo leaves it expired.
    const earlier = await newMatch();
    await worker.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired'
       WHERE id = ${earlier.session}::uuid`);
    const blockId2 = await block(earlier.a, earlier.b);
    await unblock(earlier.a, blockId2);
    expect(await sessionOf(earlier.session)).toMatchObject({ status: 'expired' });
    expect(await matchOf(earlier.match)).toMatchObject({ status: 'active' });
  });
});
