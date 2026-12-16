import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { finalizeBlock } from './blocks';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';

// Proves migration 0106_block_finalize.sql (MOD-09-WRK-02, P-0497, TRX-286; closes GAP-MOD09-32):
// blocks.finalized_at and the finder's index; finalize_block() created again with a wider result
// (what it closed and the pair), finalized_at set once and a no-op afterwards, still a definer
// with the pinned search_path and still app_worker's alone after the DROP (a lost grant fails
// here); unblock_member() past the window still finalizes first; the blocks.finalize job row.
// Fixtures use the worker login; every member is synthetic and made here; the rows go in afterAll.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('0106 · deferred block effects', () => {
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
      VALUES (${`p0497-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG',
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Fz${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };

  /** A pair (stored order) with an active match and an open match conversation. */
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

  const block = (actor: string, target: string, undoSeconds = 6) =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<{ id: string }>(sql`
          SELECT o_block_id::text AS id
            FROM block_member(${actor}::uuid, ${target}::uuid, 'chat_actions', ${undoSeconds}::int)`),
      ),
    ).then((row) => row.id);
  const unblock = (actor: string, blockId: string) =>
    withMemberTx(member, actor, (tx) =>
      one(
        tx.execute<{ via: string }>(sql`
          SELECT o_via AS via FROM unblock_member(${actor}::uuid, ${blockId}::uuid, 48)`),
      ),
    );
  const finalize = (blockId: string) => withWorkerTx(worker, (tx) => finalizeBlock(tx, blockId));
  const windowOver = (blockId: string) =>
    worker.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '1 second' WHERE id = ${blockId}::uuid`,
    );
  const finalizedAt = async (blockId: string) =>
    (
      await one(
        worker.db.execute<{ at: string | null }>(
          sql`SELECT finalized_at::text AS at FROM blocks WHERE id = ${blockId}::uuid`,
        ),
      )
    ).at;
  const stateOf = async (chat: { match: string; conversation: string }) =>
    one(
      worker.db.execute<{ match: string; conv: string; reason: string | null }>(sql`
        SELECT (SELECT status::text FROM matches WHERE id = ${chat.match}::uuid) AS match,
               c.state::text AS conv, c.closed_reason AS reason
          FROM conversations c WHERE c.id = ${chat.conversation}::uuid`),
    );

  test('finalized_at is a nullable timestamptz; the finder index covers live, unfinalized blocks', async () => {
    const [column] = await worker.db.execute<{ type: string; nullable: string }>(sql`
      SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'blocks' AND column_name = 'finalized_at'`);
    expect(column).toEqual({ type: 'timestamp with time zone', nullable: 'YES' });
    const [index] = await worker.db.execute<{ def: string }>(
      sql`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_blocks_to_finalize'`,
    );
    expect(index!.def).toBe(
      'CREATE INDEX idx_blocks_to_finalize ON public.blocks USING btree (undo_until) WHERE ((unblocked_at IS NULL) AND (finalized_at IS NULL))',
    );
  });

  test('after the DROP: still a definer with the pinned search_path, EXECUTE for app_worker alone', async () => {
    const [def] = await worker.db.execute<{ definer: boolean; path: boolean; result: string }>(sql`
      SELECT prosecdef AS definer,
             coalesce('search_path=public, pg_temp' = ANY(proconfig), false) AS path,
             pg_get_function_result(oid) AS result
        FROM pg_proc WHERE proname = 'finalize_block'`);
    expect(def).toEqual({
      definer: true,
      path: true,
      result:
        'TABLE(o_match_blocked boolean, o_closed integer, o_conversation_ids uuid[], o_blocker uuid, o_blocked uuid)',
    });
    // The ACL itself: app_worker holds EXECUTE; PUBLIC (no '=X' entry), app_api and app_admin_api do not.
    const [acl] = await worker.db.execute<{ acl: string[] }>(
      sql`SELECT coalesce(proacl::text[], '{}') AS acl FROM pg_proc WHERE proname = 'finalize_block'`,
    );
    expect(acl!.acl.some((entry) => entry.startsWith('app_worker=X'))).toBe(true);
    expect(acl!.acl.some((entry) => entry.startsWith('=X'))).toBe(false);
    const roles = await worker.db.execute<{ role: string; can: boolean }>(sql`
      SELECT r AS role, has_function_privilege(r, 'finalize_block(uuid)', 'EXECUTE') AS can
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r ORDER BY r`);
    expect([...roles]).toEqual([
      { role: 'app_admin_api', can: false },
      { role: 'app_api', can: false },
      { role: 'app_worker', can: true },
    ]);
  });

  test('past the window: closes, names what it closed and the pair, sets finalized_at once', async () => {
    const chat = await newMatchChat();
    const id = await block(chat.a, chat.b);
    // Inside the window: nothing, not marked.
    expect(await finalize(id)).toMatchObject({
      matchBlocked: false,
      closed: 0,
      conversationIds: [],
    });
    expect(await finalizedAt(id)).toBeNull();
    await windowOver(id);
    expect(await finalize(id)).toEqual({
      matchBlocked: true,
      closed: 1,
      conversationIds: [chat.conversation],
      blockerId: chat.a,
      blockedId: chat.b,
    });
    const at = await finalizedAt(id);
    expect(at).not.toBeNull();
    expect(await stateOf(chat)).toEqual({ match: 'blocked', conv: 'closed', reason: 'blocked' });
    // Once finalized: a no-op, and finalized_at keeps its first time.
    expect(await finalize(id)).toMatchObject({
      matchBlocked: false,
      closed: 0,
      conversationIds: [],
    });
    expect(await finalizedAt(id)).toBe(at);
    // Unknown block: nothing, no pair.
    expect(await finalize(randomUUID())).toEqual({
      matchBlocked: false,
      closed: 0,
      conversationIds: [],
      blockerId: null,
      blockedId: null,
    });
  });

  test('a block with nothing left to close is still marked finalized', async () => {
    const [p, q] = [await newMember(), await newMember()];
    const id = await block(p, q);
    await windowOver(id);
    expect(await finalize(id)).toMatchObject({ matchBlocked: false, closed: 0 });
    expect(await finalizedAt(id)).not.toBeNull();
  });

  test('an Undo in time is never finalized, even once the window has passed', async () => {
    const chat = await newMatchChat();
    const id = await block(chat.a, chat.b, 30);
    expect((await unblock(chat.a, id)).via).toBe('undo_toast');
    await windowOver(id);
    expect(await finalize(id)).toMatchObject({ matchBlocked: false, closed: 0 });
    expect(await finalizedAt(id)).toBeNull();
    expect(await stateOf(chat)).toEqual({ match: 'active', conv: 'open', reason: null });
  });

  test('unblock_member past the window still finalizes first, once; finalize afterwards is a no-op', async () => {
    const chat = await newMatchChat();
    const id = await block(chat.a, chat.b);
    await windowOver(id);
    expect((await unblock(chat.a, id)).via).toBe('blocked_list');
    expect(await finalizedAt(id)).not.toBeNull();
    expect(await stateOf(chat)).toEqual({ match: 'blocked', conv: 'closed', reason: 'blocked' });
    expect(await finalize(id)).toMatchObject({ matchBlocked: false, closed: 0 });
  });

  test('blocks.finalize is catalogued every minute, runnable on demand, not destructive', async () => {
    const [row] = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT schedule, cron, module, run_now_allowed, is_destructive, is_active
        FROM worker_jobs WHERE name = 'blocks.finalize'`);
    expect(row).toEqual({
      schedule: 'every minute',
      cron: '* * * * *',
      module: 'A14',
      run_now_allowed: true,
      is_destructive: false,
      is_active: true,
    });
  });
});
