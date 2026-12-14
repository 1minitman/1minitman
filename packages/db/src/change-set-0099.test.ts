import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';

// Proves migration 0099_blocks.sql (MOD-09-API-03, P-0484, TRX-277) on a real database:
// block_member() (once per live pair, any existing member, the pair's open conversations),
// unblock_member() (Undo inside the window with nothing else written; after it the irreversible
// effects through finalize_block(), then the cooldown both ways), finalize_block() (match blocked,
// conversations closed blocked, idempotent, a no-op inside the window or after an Undo),
// list_my_blocks() (newest first by keyset, placeholders for a member deleted since), the 0007
// actor guard and the grants. Calls run as the member API (app_api with the member context) or
// the worker; fixtures and reads use the worker login, which bypasses row-level security. Every
// member is synthetic and made here; the rows go in afterAll.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

/** The SQLSTATE of a failed query, through Drizzle's wrapping. */
const codeOf = (error: unknown): string => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const found = (e as { code?: unknown }).code;
    if (typeof found === 'string') return found;
  }
  return 'none';
};

describe.skipIf(!ready)('0099 · blocks', () => {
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
      VALUES (${`p0484-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG',
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Bk${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };

  /** A pair (stored order) with an active match and an open match conversation, both holding a slot. */
  const newMatchChat = async () => {
    const [x, y] = [await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${randomUUID()})`,
    );
    const m = await one(
      worker.db.execute<{ m: string }>(sql`
        SELECT o_match_id::text AS m FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${randomUUID()})`),
    );
    const conv = await one(
      worker.db.execute<{ id: string }>(sql`
        INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
        VALUES ('match', ${a}::uuid, ${b}::uuid, ${m.m}::uuid, 'open', 'both_keep')
        RETURNING id::text AS id`),
    );
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${conv.id}::uuid, ${a}::uuid, true, now()), (${conv.id}::uuid, ${b}::uuid, true, now())`);
    return { a, b, match: m.m, conversation: conv.id };
  };

  type Blocked = {
    o_block_id: string;
    o_undo_until: string;
    o_created: boolean;
    o_conversation_ids: string[];
  };
  const block = (actor: string, target: string, undoSeconds = 6, surface = 'chat_actions') =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<Blocked>(sql`
          SELECT o_block_id::text, o_undo_until, o_created, o_conversation_ids::text[]
            FROM block_member(${actor}::uuid, ${target}::uuid, ${surface}, ${undoSeconds}::int)`),
      ),
    );
  type Unblocked = {
    o_changed: boolean;
    o_via: string;
    o_user_a: string;
    o_user_b: string;
    o_conversation_ids: string[];
  };
  const unblock = (actor: string, blockId: string, rematchHours = 48) =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<Unblocked>(sql`
          SELECT o_changed, o_via, o_user_a::text, o_user_b::text, o_conversation_ids::text[]
            FROM unblock_member(${actor}::uuid, ${blockId}::uuid, ${rematchHours}::int)`),
      ),
    );
  const finalize = (blockId: string) =>
    withWorkerTx(worker, (tx) =>
      one(
        tx.execute<{ o_match_blocked: boolean; o_closed: number }>(
          // The two 0099 columns; 0106 widens the result (change-set-0106.test.ts).
          sql`SELECT o_match_blocked, o_closed FROM finalize_block(${blockId}::uuid)`,
        ),
      ),
    );
  type Listed = {
    o_block_id: string;
    o_user_id: string;
    o_created_at: string;
    o_undo_until: string;
    o_nickname: string | null;
    o_main_photo_media_id: string | null;
    o_main_photo_variants: unknown;
  };
  const list = (actor: string, limit = 50, before: { created: string; id: string } | null = null) =>
    withMemberTx(member, actor, (tx) =>
      tx.execute<Listed>(sql`
        SELECT o_block_id::text, o_user_id::text, o_created_at::text, o_undo_until::text, o_nickname,
               o_main_photo_media_id::text, o_main_photo_variants
          FROM list_my_blocks(${actor}::uuid, ${before?.created ?? null}::timestamptz,
                              ${before?.id ?? null}::uuid, ${limit}::int)`),
    );
  const windowOver = (blockId: string) =>
    worker.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '1 second' WHERE id = ${blockId}::uuid`,
    );
  const failure = (work: Promise<unknown>) => work.then(() => 'ok', codeOf);

  type Pair = { match: string; ended_by: string | null; ended_reason: string | null };
  const matchOf = (id: string) =>
    one(
      worker.db.execute<Pair>(sql`
        SELECT status::text AS match, ended_by::text, ended_reason FROM matches WHERE id = ${id}::uuid`),
    );
  type Conv = { state: string; closed_reason: string | null; hidden: number; slots: number };
  const convOf = (id: string) =>
    one(
      worker.db.execute<Conv>(sql`
        SELECT c.state::text AS state, c.closed_reason,
               (SELECT count(*)::int FROM conversation_participants p
                 WHERE p.conversation_id = c.id AND p.hidden_at IS NOT NULL) AS hidden,
               (SELECT count(*)::int FROM conversation_participants p
                 WHERE p.conversation_id = c.id AND p.holds_slot) AS slots
          FROM conversations c WHERE c.id = ${id}::uuid`),
    );
  const cooldowns = async (a: string, b: string) =>
    (
      await worker.db.execute<{ dir: string; hours: number }>(sql`
        SELECT CASE WHEN user_id = ${a}::uuid THEN 'a>b' ELSE 'b>a' END AS dir,
               round(extract(epoch FROM until - now()) / 3600)::int AS hours
          FROM pair_cooldowns
         WHERE reason = 'unblocked'
           AND ((user_id = ${a}::uuid AND other_id = ${b}::uuid) OR (user_id = ${b}::uuid AND other_id = ${a}::uuid))
         ORDER BY 1`)
    ).map((row) => `${row.dir} ${row.hours}h`);
  const OPEN: Conv = { state: 'open', closed_reason: null, hidden: 0, slots: 2 };
  const CLOSED_BLOCKED: Conv = { state: 'closed', closed_reason: 'blocked', hidden: 2, slots: 0 };

  test('a block: written once per live pair with its own undo window; returns the open conversations', async () => {
    const chat = await newMatchChat();
    const first = await block(chat.a, chat.b, 30);
    expect(first.o_created).toBe(true);
    expect(first.o_conversation_ids).toEqual([chat.conversation]);
    const seconds = (new Date(first.o_undo_until).getTime() - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(20);
    expect(seconds).toBeLessThanOrEqual(31);
    // A repeat: the live row, unchanged, created false.
    const again = await block(chat.a, chat.b, 300, 'spec_profile');
    expect(again).toMatchObject({ o_block_id: first.o_block_id, o_created: false });
    expect(again.o_undo_until).toBe(first.o_undo_until);
    const rows = await one(
      worker.db.execute<{ n: number; surface: string }>(sql`
        SELECT count(*)::int AS n, min(surface) AS surface FROM blocks WHERE blocker_id = ${chat.a}::uuid`),
    );
    expect(rows).toEqual({ n: 1, surface: 'chat_actions' });
    // The block itself closes nothing: the match and the conversation wait for the API and finalize.
    expect(await matchOf(chat.match)).toEqual({
      match: 'active',
      ended_by: null,
      ended_reason: null,
    });
    expect(await convOf(chat.conversation)).toEqual(OPEN);
  });

  test('both members block each other: two rows; one Undo leaves the pair hidden', async () => {
    const chat = await newMatchChat();
    const byA = await block(chat.a, chat.b);
    // b can block a although a blocked b first: a refusal would reveal a's block.
    const byB = await block(chat.b, chat.a);
    expect(byB.o_created).toBe(true);
    expect(byB.o_block_id).not.toBe(byA.o_block_id);
    await withMemberTx(member, chat.a, (tx) =>
      tx.execute(
        sql`SELECT * FROM close_conversation(${chat.conversation}::uuid, 'blocked', ${chat.a}::uuid)`,
      ),
    );
    expect((await unblock(chat.a, byA.o_block_id)).o_via).toBe('undo_toast');
    const shown = await withMemberTx(member, chat.a, (tx) =>
      one(
        tx.execute<{ shown: boolean }>(
          sql`SELECT unhide_conversation(${chat.conversation}::uuid, ${chat.a}::uuid) AS shown`,
        ),
      ),
    );
    expect(shown.shown).toBe(false);
    expect(await convOf(chat.conversation)).toEqual({ ...OPEN, hidden: 2 });
  });

  test('Undo inside the window: undo_toast, no cooldown, nothing finalized; the conversation can be shown again', async () => {
    const chat = await newMatchChat();
    const made1 = await block(chat.a, chat.b);
    await withMemberTx(member, chat.a, (tx) =>
      tx.execute(
        sql`SELECT * FROM close_conversation(${chat.conversation}::uuid, 'blocked', ${chat.a}::uuid)`,
      ),
    );
    expect(await convOf(chat.conversation)).toEqual({ ...OPEN, hidden: 2 });
    expect(await unblock(chat.a, made1.o_block_id)).toEqual({
      o_changed: true,
      o_via: 'undo_toast',
      o_user_a: chat.a,
      o_user_b: chat.b,
      o_conversation_ids: [chat.conversation],
    });
    expect(await cooldowns(chat.a, chat.b)).toEqual([]);
    expect(await matchOf(chat.match)).toMatchObject({ match: 'active' });
    const shown = await withMemberTx(member, chat.a, (tx) =>
      one(
        tx.execute<{ shown: boolean }>(
          sql`SELECT unhide_conversation(${chat.conversation}::uuid, ${chat.a}::uuid) AS shown`,
        ),
      ),
    );
    expect(shown.shown).toBe(true);
    expect(await convOf(chat.conversation)).toEqual(OPEN);
    // Again: unchanged, the stored way returned.
    expect(await unblock(chat.a, made1.o_block_id)).toMatchObject({
      o_changed: false,
      o_via: 'undo_toast',
    });
    // A finalize after the Undo changes nothing, even once the window has passed.
    await windowOver(made1.o_block_id);
    expect(await finalize(made1.o_block_id)).toEqual({ o_match_blocked: false, o_closed: 0 });
    expect(await convOf(chat.conversation)).toEqual(OPEN);
    expect(await matchOf(chat.match)).toMatchObject({ match: 'active' });
  });

  test('unblock from the list after the window: match blocked, conversations closed blocked, cooldown both ways', async () => {
    const chat = await newMatchChat();
    const made1 = await block(chat.b, chat.a);
    expect(made1.o_conversation_ids).toEqual([chat.conversation]);
    await windowOver(made1.o_block_id);
    // An earlier, longer cooldown for one direction is kept.
    await worker.db.execute(sql`
      INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
      VALUES (${chat.a}::uuid, ${chat.b}::uuid, 'unblocked', now() + interval '100 hours')`);
    expect(await unblock(chat.b, made1.o_block_id, 48)).toEqual({
      o_changed: true,
      o_via: 'blocked_list',
      o_user_a: chat.a,
      o_user_b: chat.b,
      o_conversation_ids: [],
    });
    expect(await matchOf(chat.match)).toEqual({
      match: 'blocked',
      ended_by: chat.b,
      ended_reason: 'block',
    });
    expect(await convOf(chat.conversation)).toEqual(CLOSED_BLOCKED);
    expect(await cooldowns(chat.a, chat.b)).toEqual(['a>b 100h', 'b>a 48h']);
    // An Undo of the toast after this changes nothing; the way stays blocked_list.
    expect(await unblock(chat.b, made1.o_block_id)).toMatchObject({
      o_changed: false,
      o_via: 'blocked_list',
    });
    // Blocked again: the closed conversation is not returned.
    const again = await block(chat.b, chat.a);
    expect(again).toMatchObject({ o_created: true, o_conversation_ids: [] });
  });

  test('finalize: only after the window and while the block is live; a second call changes nothing', async () => {
    const chat = await newMatchChat();
    const made1 = await block(chat.a, chat.b);
    // Inside the window: nothing.
    expect(await finalize(made1.o_block_id)).toEqual({ o_match_blocked: false, o_closed: 0 });
    expect(await matchOf(chat.match)).toMatchObject({ match: 'active' });
    expect(await convOf(chat.conversation)).toEqual(OPEN);
    await windowOver(made1.o_block_id);
    expect(await finalize(made1.o_block_id)).toEqual({ o_match_blocked: true, o_closed: 1 });
    const closedAt = await one(
      worker.db.execute<{ at: string }>(
        sql`SELECT closed_at::text AS at FROM conversations WHERE id = ${chat.conversation}::uuid`,
      ),
    );
    expect(await finalize(made1.o_block_id)).toEqual({ o_match_blocked: false, o_closed: 0 });
    expect(await matchOf(chat.match)).toEqual({
      match: 'blocked',
      ended_by: chat.a,
      ended_reason: 'block',
    });
    expect(await convOf(chat.conversation)).toEqual(CLOSED_BLOCKED);
    expect(
      await one(
        worker.db.execute<{ at: string }>(
          sql`SELECT closed_at::text AS at FROM conversations WHERE id = ${chat.conversation}::uuid`,
        ),
      ),
    ).toEqual(closedAt);
    // An unknown block: nothing, no error.
    expect(await finalize(randomUUID())).toEqual({ o_match_blocked: false, o_closed: 0 });
  });

  test('an undo window of 0: the window is already over when the block is written', async () => {
    const chat = await newMatchChat();
    const made1 = await block(chat.a, chat.b, 0);
    expect(await finalize(made1.o_block_id)).toEqual({ o_match_blocked: true, o_closed: 1 });
    expect((await unblock(chat.a, made1.o_block_id, 0)).o_via).toBe('blocked_list');
  });

  test('the blocked list: newest first by keyset; a member deleted since keeps a row with no name or photo', async () => {
    const actor = await newMember();
    const [p, q, r] = [await newMember(), await newMember(), await newMember()];
    const media = await one(
      worker.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match, moderation_status, variants)
        VALUES (${q}::uuid, 'photo', ${`test/p0484/${randomUUID()}`}, 'image/jpeg', 10, 'active', 'match', 'approved',
                '{"review": {"key": "k", "mime": "image/jpeg"}}'::jsonb)
        RETURNING id::text AS id`),
    );
    await worker.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${q}::uuid, ${media.id}::uuid, 'photo', 1, true)`);
    const ids: string[] = [];
    for (const target of [p, q, r]) {
      ids.push((await block(actor, target)).o_block_id);
      await worker.db.execute(sql`
        UPDATE blocks SET created_at = created_at - make_interval(secs => ${10 - ids.length}::int)
         WHERE id = ${ids.at(-1)!}::uuid`);
    }
    const firstPage = await list(actor, 2);
    expect(firstPage.map((row) => row.o_user_id)).toEqual([r, q]);
    expect(firstPage[1]).toMatchObject({
      o_main_photo_media_id: media.id,
      o_main_photo_variants: { review: { key: 'k', mime: 'image/jpeg' } },
    });
    // A main photo that is not active (hidden by moderation) is not given.
    await worker.db.execute(
      sql`UPDATE media_assets SET status = 'hidden' WHERE id = ${media.id}::uuid`,
    );
    expect((await list(actor, 2))[1]).toMatchObject({
      o_main_photo_media_id: null,
      o_main_photo_variants: null,
    });
    await worker.db.execute(
      sql`UPDATE media_assets SET status = 'active' WHERE id = ${media.id}::uuid`,
    );
    expect(firstPage[1]!.o_nickname).toMatch(/^Bk\d+x$/);
    const last = firstPage[1]!;
    const secondPage = await list(actor, 2, { created: last.o_created_at, id: last.o_block_id });
    expect(secondPage.map((row) => row.o_user_id)).toEqual([p]);

    // q deleted since the block: no name, no photo; the row stays and can still be unblocked.
    await worker.db.execute(
      sql`UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = ${q}::uuid`,
    );
    const after = await list(actor);
    expect(after.find((row) => row.o_user_id === q)).toMatchObject({
      o_nickname: null,
      o_main_photo_media_id: null,
      o_main_photo_variants: null,
    });
    expect(after).toHaveLength(3);
    expect((await unblock(actor, ids[1]!)).o_changed).toBe(true);
    expect((await list(actor)).map((row) => row.o_user_id)).toEqual([r, p]);
    // And a deleted member cannot be blocked anew.
    expect(await failure(block(actor, q))).toBe('P0002');
  });

  test('refusals: self, unknown member, bad surface, undo or rematch out of range, someone else’s block, bad page', async () => {
    const chat = await newMatchChat();
    expect(await failure(block(chat.a, chat.a))).toBe('22023');
    expect(await failure(block(chat.a, randomUUID()))).toBe('P0002');
    expect(await failure(block(chat.a, chat.b, 6, 'nowhere'))).toBe('22023');
    expect(await failure(block(chat.a, chat.b, -1))).toBe('22023');
    expect(await failure(block(chat.a, chat.b, 3601))).toBe('22023');
    expect((await block(chat.a, chat.b, 3600)).o_created).toBe(true);
    const theirs = await block(chat.b, chat.a);
    // Another member's block and an unknown block are one answer.
    expect(await failure(unblock(chat.a, theirs.o_block_id))).toBe('P0002');
    expect(await failure(unblock(chat.a, randomUUID()))).toBe('P0002');
    expect(await failure(unblock(chat.b, theirs.o_block_id, -1))).toBe('22023');
    expect(await failure(unblock(chat.b, theirs.o_block_id, 8761))).toBe('22023');
    expect(await failure(list(chat.a, 0))).toBe('22023');
    expect(await failure(list(chat.a, 101))).toBe('22023');
    expect(
      await failure(
        withMemberTx(member, chat.a, (tx) =>
          tx.execute(sql`SELECT * FROM list_my_blocks(${chat.a}::uuid, now(), NULL, 10)`),
        ),
      ),
    ).toBe('22023');
    // The block that b still holds is untouched.
    expect((await list(chat.b)).map((row) => row.o_block_id)).toEqual([theirs.o_block_id]);
  });

  test('the actor guard: another member as actor, or no member context, is refused', async () => {
    const chat = await newMatchChat();
    const made1 = await block(chat.a, chat.b);
    const asOther = (query: ReturnType<typeof sql>) =>
      failure(withMemberTx(member, chat.b, (tx) => tx.execute(query)));
    expect(
      await asOther(
        sql`SELECT * FROM block_member(${chat.a}::uuid, ${chat.b}::uuid, 'chat_actions', 6)`,
      ),
    ).toBe('42501');
    expect(
      await asOther(
        sql`SELECT * FROM unblock_member(${chat.a}::uuid, ${made1.o_block_id}::uuid, 48)`,
      ),
    ).toBe('42501');
    expect(await asOther(sql`SELECT * FROM list_my_blocks(${chat.a}::uuid, NULL, NULL, 10)`)).toBe(
      '42501',
    );
    const noContext = (query: ReturnType<typeof sql>) =>
      failure(member.db.transaction((tx) => tx.execute(query)));
    expect(
      await noContext(
        sql`SELECT * FROM block_member(${chat.a}::uuid, ${chat.b}::uuid, 'chat_actions', 6)`,
      ),
    ).toBe('42501');
    expect(
      await noContext(sql`SELECT * FROM list_my_blocks(${chat.a}::uuid, NULL, NULL, 10)`),
    ).toBe('42501');
  });

  test('grants: the three member functions for the member API, finalize for the worker; all definers', async () => {
    const rows = await worker.db.execute<{ fn: string; role: string; can: boolean }>(sql`
      SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS can
        FROM (VALUES ('block_member(uuid, uuid, text, integer)'), ('unblock_member(uuid, uuid, integer)'),
                     ('list_my_blocks(uuid, timestamp with time zone, uuid, integer)'),
                     ('finalize_block(uuid)')) f(fn),
             (VALUES ('app_api'), ('app_worker'), ('app_admin_api')) r(role)`);
    expect(rows.map((row) => `${row.fn.split('(')[0]} ${row.role} ${row.can}`).sort()).toEqual([
      'block_member app_admin_api false',
      'block_member app_api true',
      'block_member app_worker false',
      'finalize_block app_admin_api false',
      'finalize_block app_api false',
      'finalize_block app_worker true',
      'list_my_blocks app_admin_api false',
      'list_my_blocks app_api true',
      'list_my_blocks app_worker false',
      'unblock_member app_admin_api false',
      'unblock_member app_api true',
      'unblock_member app_worker false',
    ]);
    const defs = await worker.db.execute<{ name: string; definer: boolean; path: boolean }>(sql`
      SELECT proname AS name, prosecdef AS definer,
             coalesce('search_path=public, pg_temp' = ANY(proconfig), false) AS path
        FROM pg_proc WHERE proname IN ('block_member', 'unblock_member', 'list_my_blocks', 'finalize_block')
       ORDER BY 1`);
    expect([...defs]).toEqual([
      { name: 'block_member', definer: true, path: true },
      { name: 'finalize_block', definer: true, path: true },
      { name: 'list_my_blocks', definer: true, path: true },
      { name: 'unblock_member', definer: true, path: true },
    ]);
    // The member API cannot call finalize itself.
    const chat = await newMatchChat();
    const made1 = await block(chat.a, chat.b);
    expect(
      await failure(
        withMemberTx(member, chat.a, (tx) =>
          tx.execute(sql`SELECT * FROM finalize_block(${made1.o_block_id}::uuid)`),
        ),
      ),
    ).toBe('42501');
  });
});
