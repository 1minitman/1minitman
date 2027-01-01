import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';
import { createBlocksFinalize, finalizeBlocks } from './blocks-finalize';

// blocks.finalize as app_worker (MOD-09-WRK-02, P-0497; TRX-286; GAP-MOD09-32). No calendar date
// is written down: every time is the database's now() moved by a few seconds, and the job's clock
// is that same instant, so the tests mean the same on any day. Runs are limited to this file's
// blocks (`onlyIds`: the database is shared in CI). Unblocking goes through the member API login.

const memberUrl = process.env.DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

/** A publisher double recording every frame; `fail` counts every frame failed, `crash` throws. */
const recordingEvents = (mode: 'ok' | 'fail' | 'crash' = 'ok') => {
  const frames: MemberFrame[] = [];
  let closed = 0;
  const events: MemberEvents = {
    publish: (batch) => {
      if (mode === 'crash') return Promise.reject(new Error('worker stopped'));
      frames.push(...batch);
      return Promise.resolve(mode === 'fail' ? batch.length : 0);
    },
    close: () => {
      closed += 1;
    },
  };
  return { events, frames, closed: () => closed };
};

describe.skipIf(!databaseTestsReady || !memberUrl)('blocks.finalize', () => {
  let db: Database;
  let member: Database;
  let n = 0;

  beforeAll(() => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await locked(async () => {
      const users = sql`(SELECT id FROM users WHERE email LIKE ${`bfz.${run}.%`})`;
      await db.db.execute(sql`DELETE FROM reaction_history
                               WHERE actor_id IN ${users} OR target_id IN ${users}`);
      await db.db.execute(sql`DELETE FROM conversations
                               WHERE user_a IN ${users} OR user_b IN ${users}`);
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`bfz.${run}.%`}`);
    });
    await db.close();
    await member.close();
  });

  /** The database's clock, the one finalize_block() reads. */
  const dbNow = async () => {
    const [row] = await db.db.execute<{ now: string }>(sql`SELECT now()::text AS now`);
    return new Date(row!.now);
  };
  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`bfz.${run}.${n}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER', true, now())
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** A matched pair (stored order) with an open match conversation. */
  const pair = async () => {
    const [a, b] = [await user(), await user()].sort() as [string, string];
    await db.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${crypto.randomUUID()})`,
    );
    const [m] = await db.db.execute<{ id: string }>(sql`
      SELECT o_match_id::text AS id
        FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${crypto.randomUUID()})`);
    const [c] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${a}::uuid, ${b}::uuid, ${m!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`);
    return { a, b, match: m!.id, conversation: c!.id };
  };
  /** A live block whose window ends `seconds` from the database's now (negative: already over). */
  const block = async (blocker: string, blocked: string, seconds: number) => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface, undo_until)
      VALUES (${blocker}::uuid, ${blocked}::uuid, 'chat_actions', now() + make_interval(secs => ${seconds}))
      RETURNING id::text AS id`);
    return row!.id;
  };
  const stateOf = async (p: { match: string; conversation: string }) => {
    const [row] = await db.db.execute<{ match: string; conv: string; reason: string | null }>(sql`
      SELECT (SELECT status::text FROM matches WHERE id = ${p.match}::uuid) AS match,
             c.state::text AS conv, c.closed_reason AS reason
        FROM conversations c WHERE c.id = ${p.conversation}::uuid`);
    return row!;
  };
  const finalizedAt = async (id: string) => {
    const [row] = await db.db.execute<{ at: string | null }>(
      sql`SELECT finalized_at::text AS at FROM blocks WHERE id = ${id}::uuid`,
    );
    return row!.at;
  };
  const CLOSED = { match: 'blocked', conv: 'closed', reason: 'blocked' };
  const LIVE = { match: 'active', conv: 'open', reason: null };

  test('past the window: match blocked, conversation closed blocked; the blocker told blocked, the other unmatched', async () => {
    const p = await pair();
    const id = await block(p.b, p.a, -5);
    const { events, frames } = recordingEvents();
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: await dbNow(),
        events,
        onlyIds: [id],
      }),
    ).toEqual({ finalized: 1, closed: 1 });
    expect(await stateOf(p)).toEqual(CLOSED);
    expect(await finalizedAt(id)).not.toBeNull();
    expect(frames).toEqual([
      {
        userId: p.a,
        type: 'conversation.closed',
        data: { conversation_id: p.conversation, reason: 'unmatched' },
      },
      {
        userId: p.b,
        type: 'conversation.closed',
        data: { conversation_id: p.conversation, reason: 'blocked' },
      },
    ]);
  });

  test('inside the window nothing happens; the job’s clock decides which blocks are due', async () => {
    const p = await pair();
    const inside = await block(p.a, p.b, 60);
    const q = await pair();
    const over = await block(q.a, q.b, -5);
    const { events, frames } = recordingEvents();
    const now = await dbNow();
    // A clock an hour behind sees neither as due.
    const early = new Date(now.getTime() - 3_600_000);
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: early,
        events,
        onlyIds: [inside, over],
      }),
    ).toEqual({ finalized: 0, closed: 0 });
    expect(
      await finalizeBlocks(db, { logger: recordingLogger(), now, events, onlyIds: [inside, over] }),
    ).toEqual({ finalized: 1, closed: 1 });
    expect(await stateOf(p)).toEqual(LIVE);
    expect(await finalizedAt(inside)).toBeNull();
    expect(await stateOf(q)).toEqual(CLOSED);
    expect(frames).toHaveLength(2);
  });

  /** An accepted date of the pair in their conversation, `startsInHours` from now. */
  const dateOf = async (p: { a: string; conversation: string }, startsInHours: number) => {
    const [venue] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Finalize ${run} ${n}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`);
    const [m] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                           status)
      VALUES ('date', 'Coffee', ${p.a}::uuid, ${p.conversation}::uuid, ${venue!.id}::uuid,
              now() + make_interval(hours => ${startsInHours}),
              now() + make_interval(hours => ${startsInHours + 2}), 'accepted')
      RETURNING id::text AS id`);
    return { meetup: m!.id, venue: venue!.id };
  };
  const dateState = async (id: string) => {
    const [row] = await db.db.execute<{ status: string; reason: string | null }>(sql`
      SELECT status::text AS status, cancel_reason_code AS reason FROM meetups
       WHERE id = ${id}::uuid`);
    return row!;
  };

  test('rule 29 (P-0850): the job’s finalize cancels the pair’s open date as member_cancelled; inside the window it stays open', async () => {
    const p = await pair();
    const { meetup, venue } = await dateOf(p, 24);
    const id = await block(p.a, p.b, 60);
    const finalizeNow = (now: Date) =>
      finalizeBlocks(db, {
        logger: recordingLogger(),
        now,
        events: recordingEvents().events,
        onlyIds: [id],
      });
    await finalizeNow(await dbNow());
    expect(await dateState(meetup)).toEqual({ status: 'accepted', reason: null });
    await db.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '5 seconds' WHERE id = ${id}::uuid`,
    );
    await finalizeNow(await dbNow());
    expect(await dateState(meetup)).toEqual({ status: 'cancelled', reason: 'member_cancelled' });
    await db.db.execute(sql`DELETE FROM meetups WHERE id = ${meetup}::uuid`);
    await db.db.execute(sql`DELETE FROM venues WHERE id = ${venue}::uuid`);
  });

  test('P-1367: the cancelled date’s meetup.updated goes to its creator only, whichever side blocked', async () => {
    for (const creatorBlocks of [true, false]) {
      const p = await pair();
      const { meetup, venue } = await dateOf(p, 24);
      const id = creatorBlocks ? await block(p.a, p.b, -5) : await block(p.b, p.a, -5);
      const recorded = recordingEvents();
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: await dbNow(),
        events: recorded.events,
        onlyIds: [id],
      });
      const meetupFrames = recorded.frames.filter((f) => f.type === 'meetup.updated');
      expect({ creatorBlocks, frames: meetupFrames }).toEqual({
        creatorBlocks,
        frames: [
          { userId: p.a, type: 'meetup.updated', data: { meetup_id: meetup, status: 'cancelled' } },
        ],
      });
      expect(JSON.stringify(meetupFrames)).not.toContain(p.b);
      await db.db.execute(sql`DELETE FROM meetups WHERE id = ${meetup}::uuid`);
      await db.db.execute(sql`DELETE FROM venues WHERE id = ${venue}::uuid`);
    }
  });

  test('an Undo in time is never finalized', async () => {
    const p = await pair();
    const id = await block(p.a, p.b, 30);
    await withMemberTx(member, p.a, (tx) =>
      tx.execute(sql`SELECT * FROM unblock_member(${p.a}::uuid, ${id}::uuid, 48)`),
    );
    await db.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '5 seconds' WHERE id = ${id}::uuid`,
    );
    const { events, frames } = recordingEvents();
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: await dbNow(),
        events,
        onlyIds: [id],
      }),
    ).toEqual({ finalized: 0, closed: 0 });
    expect(await stateOf(p)).toEqual(LIVE);
    expect(await finalizedAt(id)).toBeNull();
    expect(frames).toEqual([]);
  });

  test('an unblock from the list finalizes once, through unblock_member; the job then skips it', async () => {
    const p = await pair();
    const id = await block(p.a, p.b, -5);
    await withMemberTx(member, p.a, (tx) =>
      tx.execute(sql`SELECT * FROM unblock_member(${p.a}::uuid, ${id}::uuid, 48)`),
    );
    expect(await stateOf(p)).toEqual(CLOSED);
    const { events, frames } = recordingEvents();
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: await dbNow(),
        events,
        onlyIds: [id],
      }),
    ).toEqual({ finalized: 0, closed: 0 });
    expect(frames).toEqual([]);
  });

  test('a run that stops after its first batch is finished by the next, with nothing done twice', async () => {
    const pairs = [await pair(), await pair(), await pair()];
    const ids = [];
    for (const p of pairs) ids.push(await block(p.a, p.b, -5));
    const now = await dbNow();
    const crash = recordingEvents('crash');
    // Batch 1 commits, then the publish fails hard and the run stops.
    await expect(
      finalizeBlocks(db, {
        logger: recordingLogger(),
        now,
        events: crash.events,
        onlyIds: ids,
        batchSize: 1,
      }),
    ).rejects.toThrow('worker stopped');
    const done = [];
    for (const id of ids) done.push(await finalizedAt(id));
    expect(done.filter((at) => at !== null)).toHaveLength(1);
    const { events, frames } = recordingEvents();
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now,
        events,
        onlyIds: ids,
        batchSize: 1,
      }),
    ).toEqual({ finalized: 2, closed: 2 });
    for (const p of pairs) expect(await stateOf(p)).toEqual(CLOSED);
    // Only the two blocks of this run are announced.
    expect(new Set(frames.map((f) => f.data.conversation_id)).size).toBe(2);
  });

  test('two runs at once take each block once and never announce one twice', async () => {
    const pairs = [];
    for (let i = 0; i < 6; i += 1) pairs.push(await pair());
    const ids = [];
    for (const p of pairs) ids.push(await block(p.a, p.b, -5));
    const now = await dbNow();
    const one = recordingEvents();
    const two = recordingEvents();
    const [r1, r2] = await Promise.all([
      finalizeBlocks(db, {
        logger: recordingLogger(),
        now,
        events: one.events,
        onlyIds: ids,
        batchSize: 2,
      }),
      finalizeBlocks(db, {
        logger: recordingLogger(),
        now,
        events: two.events,
        onlyIds: ids,
        batchSize: 2,
      }),
    ]);
    expect(r1.finalized + r2.finalized).toBe(6);
    const announced = [...one.frames, ...two.frames];
    expect(announced).toHaveLength(12);
    expect(new Set(announced.map((f) => `${f.userId} ${f.data.conversation_id}`)).size).toBe(12);
    for (const p of pairs) expect(await stateOf(p)).toEqual(CLOSED);
  });

  test('a block another transaction holds is skipped, not waited for; the next run takes it', async () => {
    const [p, q] = [await pair(), await pair()];
    const held = await block(p.a, p.b, -5);
    const free = await block(q.a, q.b, -5);
    const now = await dbNow();
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked = () => {};
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM blocks WHERE id = ${held}::uuid FOR UPDATE`);
      locked();
      await released;
    });
    await lockTaken;
    const { events } = recordingEvents();
    // With SKIP LOCKED the run returns at once; waiting on the held row would hit the timer.
    const outcome = await Promise.race([
      finalizeBlocks(db, { logger: recordingLogger(), now, events, onlyIds: [held, free] }),
      Bun.sleep(3_000).then(() => 'waited' as const),
    ]);
    release();
    await holder;
    expect(outcome).toEqual({ finalized: 1, closed: 1 });
    expect(await stateOf(q)).toEqual(CLOSED);
    expect(await stateOf(p)).toEqual(LIVE);
    expect(
      await finalizeBlocks(db, { logger: recordingLogger(), now, events, onlyIds: [held] }),
    ).toEqual({ finalized: 1, closed: 1 });
  });

  test('both block each other: one close, announced once, as the first finalized block words it', async () => {
    const p = await pair();
    const first = await block(p.a, p.b, -10);
    const second = await block(p.b, p.a, -5);
    const { events, frames } = recordingEvents();
    expect(
      await finalizeBlocks(db, {
        logger: recordingLogger(),
        now: await dbNow(),
        events,
        onlyIds: [first, second],
      }),
    ).toEqual({ finalized: 2, closed: 1 });
    expect(await stateOf(p)).toEqual(CLOSED);
    // The earlier window ends first, so a's block closes it: a is told blocked, b unmatched.
    expect(frames.map((f) => [f.userId, f.data.reason])).toEqual([
      [p.a, 'blocked'],
      [p.b, 'unmatched'],
    ]);
    expect(await finalizedAt(second)).not.toBeNull();
  });

  test('a failed publish is logged and the run still succeeds; the job closes its publisher', async () => {
    const p = await pair();
    const id = await block(p.a, p.b, -5);
    const logger = recordingLogger();
    const failing = recordingEvents('fail');
    const job = createBlocksFinalize({
      events: () => failing.events,
      run: { onlyIds: [id], now: await dbNow() },
    });
    await job.handle({}, { database: db, logger });
    expect(await stateOf(p)).toEqual(CLOSED);
    expect(logger.lines.some((l) => l.message === 'block close frames not published')).toBe(true);
    expect(logger.lines.find((l) => l.message === 'block finalize run')).toBeDefined();
    expect(failing.closed()).toBe(1);
  });
});
