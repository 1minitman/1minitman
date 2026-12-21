import { BLOCK_SURFACES } from '@1minitman/contracts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, sendMessage, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createMemberGuards } from '../../platform/auth/member';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { postgresCloseStore, createConversationCloser } from '../messaging';
import {
  blockedListCodec,
  createBlockService,
  mountBlockRoutes,
  postgresBlockStore,
} from './index';

// MOD-09-API-03 (P-0484, TRX-277) on PostgreSQL: the block routes as members, through migration
// 0099 and MOD-08's close path (0091). Plan §4.3 rules 9–12, §9's block rows, the coordinator's
// list-unblock-after-window case, and block secrecy: what the member blocked can observe is what
// a member nobody blocked observes. The functions' own rules are packages/db's
// change-set-0099.test.ts. Every member is synthetic; their rows go in afterAll.

const memberUrl = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;

describe.skipIf(!memberUrl || !workerUrl)('blocks on PostgreSQL (MOD-09-API-03)', () => {
  let database: Database;
  let worker: Database;
  const members: string[] = [];
  const frames: { userId: string; frame: unknown }[] = [];
  const settings = { undo: 6 as unknown, rematch: 48 as unknown };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await worker.db.execute(sql`DELETE FROM reaction_history
                                   WHERE actor_id IN ${members} OR target_id IN ${members}`);
      await worker.db.execute(sql`DELETE FROM conversations
                                   WHERE user_a IN ${members} OR user_b IN ${members}`);
      await worker.db.execute(sql`DELETE FROM users WHERE id IN ${members}`);
    }, workerUrl!);
    await database.close();
    await worker.close();
  });

  const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
  const logger = quiet as unknown as Logger;

  const app = () => {
    const closer = createConversationCloser({
      store: postgresCloseStore(database),
      publish: (userId, frame) => {
        frames.push({ userId, frame });
        return Promise.resolve();
      },
      logger,
    });
    const blocks = createBlockService({
      store: postgresBlockStore(database),
      announce: closer.announceClosed,
      config: { undoSeconds: () => settings.undo, rematchHours: () => settings.rematch },
      signer: {
        sign: (input) =>
          Promise.resolve({
            url: `https://signed.example/${input.mediaId}`,
            expires_at: '2030-01-01T00:00:00.000Z',
          }),
      },
      codec: blockedListCodec(),
      logger,
    });
    // The bearer token is the member's id: the guard's own rules are platform/auth's tests.
    const guards = createMemberGuards({
      tokens: {
        verify: (token) =>
          Promise.resolve(
            members.includes(token)
              ? { memberId: token, sessionId: randomUUID(), clientKind: 'app' }
              : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(true) },
      accountStatus: { statusOf: () => Promise.resolve('active') },
    });
    const root = createRouter();
    root.use('*', requestContext(logger));
    root.onError(errorHandler);
    root.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountBlockRoutes(v1, { guards, blocks });
    root.route('/', v1);
    return root;
  };
  let http: ReturnType<typeof app>;
  beforeAll(() => {
    http = app();
  });

  const call = async (member: string, method: string, path: string, body?: unknown) => {
    const res = await http.request(path, {
      method,
      headers: { authorization: `Bearer ${member}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  };
  /** A problem body without what differs per request (its id and instance). */
  const plain = (answer: { status: number; body: Record<string, unknown> | null }) => {
    if (!answer.body) return answer;
    const { request_id: _id, instance: _instance, ...rest } = answer.body;
    return { status: answer.status, body: rest };
  };
  const blockBy = (actor: string, target: string, surface = 'chat_actions') =>
    call(actor, 'POST', '/v1/blocks', { blocked_user_id: target, surface });

  let n = 0;
  const newMember = async () => {
    n += 1;
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`sb.${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Sb${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    members.push(row!.id);
    return row!.id;
  };
  /** A matched pair (stored order), its intro session, and an open match conversation. */
  const newMatchChat = async () => {
    const [x, y] = [await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${randomUUID()})`,
    );
    const [m] = await worker.db.execute<{ id: string; intro: string | null }>(sql`
      SELECT o_match_id::text AS id, o_intro_session_id::text AS intro
        FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${randomUUID()})`);
    const [c] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${a}::uuid, ${b}::uuid, ${m!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${c!.id}::uuid, ${a}::uuid, true, now()), (${c!.id}::uuid, ${b}::uuid, true, now())`);
    return { a, b, match: m!.id, intro: m!.intro, conversation: c!.id };
  };
  const stateOf = async (chat: { match: string; conversation: string }) => {
    const [row] = await worker.db.execute<{
      match: string;
      state: string;
      reason: string | null;
      hidden: number;
    }>(sql`
      SELECT (SELECT status::text FROM matches WHERE id = ${chat.match}::uuid) AS match,
             c.state::text AS state, c.closed_reason AS reason,
             (SELECT count(*)::int FROM conversation_participants p
               WHERE p.conversation_id = c.id AND p.hidden_at IS NOT NULL) AS hidden
        FROM conversations c WHERE c.id = ${chat.conversation}::uuid`);
    return row!;
  };
  const cooldowns = async (a: string, b: string) => {
    const rows = await worker.db.execute<{ from: string; hours: number }>(sql`
      SELECT user_id::text AS from, round(extract(epoch FROM until - now()) / 3600)::int AS hours
        FROM pair_cooldowns
       WHERE reason = 'unblocked' AND user_id IN (${a}::uuid, ${b}::uuid)
         AND other_id IN (${a}::uuid, ${b}::uuid)
       ORDER BY user_id`);
    return rows.map((row) => ({ from: row.from, hours: Number(row.hours) }));
  };
  const blockedPair = async (a: string, b: string) => {
    const [row] = await worker.db.execute<{ blocked: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM blocks
                          WHERE unblocked_at IS NULL
                            AND ((blocker_id = ${a}::uuid AND blocked_id = ${b}::uuid)
                              OR (blocker_id = ${b}::uuid AND blocked_id = ${a}::uuid))) AS blocked`,
    );
    return row!.blocked;
  };
  const windowOver = (blockId: string) =>
    worker.db.execute(
      sql`UPDATE blocks SET undo_until = now() - interval '1 second' WHERE id = ${blockId}::uuid`,
    );
  /** What `member` gets sending in `conversation`, as the send pipeline's refusal. */
  const sendAs = (member: string, conversation: string) =>
    withMemberTx(database, member, (tx) =>
      sendMessage(tx, {
        conversationId: conversation,
        senderId: member,
        clientMsgId: randomUUID(),
        kind: 'text',
        body: 'Synthetic hello',
        replyTo: null,
        effectKey: null,
        mediaIds: [],
        safetyVerdict: 'clean',
        safetyFlags: [],
        slotLimit: null,
      }),
    );
  /** The profile rows `member` may read of `other` (profiles_read). */
  const profileRows = (member: string, other: string) =>
    withMemberTx(database, member, async (tx) => {
      const rows = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM profiles WHERE user_id = ${other}::uuid`,
      );
      return Number(rows[0]!.n);
    });

  test('rule 9: a block hides the pair both ways at once and ends the intro; no frame inside the window', async () => {
    const chat = await newMatchChat();
    const before = frames.length;
    const res = await blockBy(chat.a, chat.b);
    expect(res.status).toBe(201);
    expect(await stateOf(chat)).toEqual({
      match: 'active',
      state: 'open',
      reason: null,
      hidden: 2,
    });
    expect(await blockedPair(chat.a, chat.b)).toBe(true);
    if (chat.intro) {
      const [intro] = await worker.db.execute<{ status: string }>(
        sql`SELECT status::text AS status FROM intro_sessions WHERE id = ${chat.intro}::uuid`,
      );
      expect(intro!.status).toBe('expired');
    }
    expect(frames.length).toBe(before);
    // undo_until follows block.undo_seconds (6 here), never the column's default by accident.
    const until = Date.parse(String(res.body!.undo_until));
    expect(until - Date.now()).toBeGreaterThan(3_000);
    expect(until - Date.now()).toBeLessThan(8_000);
  });

  test('a block of someone already blocked answers the live block (200); oneself 422; unknown and deleted 404 alike', async () => {
    const chat = await newMatchChat();
    const first = await blockBy(chat.a, chat.b);
    const again = await blockBy(chat.a, chat.b);
    expect(first.status).toBe(201);
    expect(again).toEqual({ status: 200, body: first.body });
    const self = await blockBy(chat.a, chat.a);
    expect(self.status).toBe(422);
    expect(JSON.stringify(self.body)).toContain('"code":"self"');
    const gone = await newMember();
    await worker.db.execute(
      sql`UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = ${gone}::uuid`,
    );
    expect(plain(await blockBy(chat.a, gone))).toEqual(plain(await blockBy(chat.a, randomUUID())));
    expect((await blockBy(chat.a, randomUUID())).status).toBe(404);
  });

  test('rule 10: Undo inside the window restores the conversation and writes no cooldown; a repeat is a no-op', async () => {
    const chat = await newMatchChat();
    const block = await blockBy(chat.a, chat.b);
    const undo = await call(chat.a, 'DELETE', `/v1/blocks/${String(block.body!.id)}`);
    expect(undo.status).toBe(204);
    expect(await stateOf(chat)).toEqual({
      match: 'active',
      state: 'open',
      reason: null,
      hidden: 0,
    });
    expect(await cooldowns(chat.a, chat.b)).toEqual([]);
    expect(await blockedPair(chat.a, chat.b)).toBe(false);
    const [via] = await worker.db.execute<{ via: string }>(
      sql`SELECT unblock_via AS via FROM blocks WHERE id = ${String(block.body!.id)}::uuid`,
    );
    expect(via!.via).toBe('undo_toast');
    expect((await call(chat.a, 'DELETE', `/v1/blocks/${String(block.body!.id)}`)).status).toBe(204);
  });

  test('rules 10–11, list unblock after the window: finalized (match blocked, conversation closed blocked), cooldown both ways, told as unmatched', async () => {
    const chat = await newMatchChat();
    settings.rematch = 12;
    try {
      const block = await blockBy(chat.a, chat.b);
      await windowOver(String(block.body!.id));
      const before = frames.length;
      expect((await call(chat.a, 'DELETE', `/v1/blocks/${String(block.body!.id)}`)).status).toBe(
        204,
      );
      expect(await stateOf(chat)).toEqual({
        match: 'blocked',
        state: 'closed',
        reason: 'blocked',
        hidden: 2,
      });
      expect(await cooldowns(chat.a, chat.b)).toEqual(
        [chat.a, chat.b].sort().map((from) => ({ from, hours: 12 })),
      );
      // The blocker is told blocked; the member blocked is told unmatched (rule 12).
      expect(frames.slice(before)).toEqual([
        {
          userId: chat.a,
          frame: {
            type: 'conversation.closed',
            data: { conversation_id: chat.conversation, reason: 'blocked' },
          },
        },
        {
          userId: chat.b,
          frame: {
            type: 'conversation.closed',
            data: { conversation_id: chat.conversation, reason: 'unmatched' },
          },
        },
      ]);
    } finally {
      settings.rematch = 48;
    }
  });

  test('rule 10: an unblock from H5 has its Undo: blocking again at once hides the pair again, with a new Undo window', async () => {
    const chat = await newMatchChat();
    const block = await blockBy(chat.a, chat.b);
    await windowOver(String(block.body!.id));
    expect((await call(chat.a, 'DELETE', `/v1/blocks/${String(block.body!.id)}`)).status).toBe(204);
    expect(await blockedPair(chat.a, chat.b)).toBe(false);
    // H5's Undo on the unblock: the same member blocks again straight away, from the blocked list
    // (surface blocked_list, migration 0218, P-0755).
    const again = await blockBy(chat.a, chat.b, 'blocked_list');
    expect(again.status).toBe(201);
    const [stored] = await worker.db.execute<{ surface: string }>(sql`
      SELECT surface FROM blocks WHERE id = ${String(again.body!.id)}::uuid`);
    expect(stored?.surface).toBe('blocked_list');
    expect(again.body!.id).not.toBe(block.body!.id);
    expect(Date.parse(String(again.body!.undo_until))).toBeGreaterThan(Date.now());
    expect(await blockedPair(chat.a, chat.b)).toBe(true);
    // And that block's own Undo still works inside its window.
    expect((await call(chat.a, 'DELETE', `/v1/blocks/${String(again.body!.id)}`)).status).toBe(204);
    expect(await blockedPair(chat.a, chat.b)).toBe(false);
  });

  test('the live blocks.surface CHECK names exactly BLOCK_SURFACES (P-0755: the contracts pin holds)', async () => {
    const [row] = await worker.db.execute<{ def: string }>(sql`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'public.blocks'::regclass AND conname = 'blocks_surface_check'`);
    const live = [...(row?.def ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect([...live].sort()).toEqual([...BLOCK_SURFACES].sort());
    expect(live).toHaveLength(BLOCK_SURFACES.length);
  });

  test('both block each other at once: one Undo leaves the pair hidden while the other block stands', async () => {
    const chat = await newMatchChat();
    const ab = await blockBy(chat.a, chat.b);
    const ba = await blockBy(chat.b, chat.a);
    expect([ab.status, ba.status]).toEqual([201, 201]);
    expect((await call(chat.a, 'DELETE', `/v1/blocks/${String(ab.body!.id)}`)).status).toBe(204);
    expect(await stateOf(chat)).toMatchObject({ state: 'open', hidden: 2 });
    expect(await blockedPair(chat.a, chat.b)).toBe(true);
  });

  test('block.undo_seconds 0 and 3600; a value out of bounds falls back to 6', async () => {
    try {
      for (const [value, low, high] of [
        [0, -2_000, 2_000],
        [3600, 3_590_000, 3_610_000],
        [99_999, 3_000, 8_000],
      ] as const) {
        settings.undo = value;
        const chat = await newMatchChat();
        const res = await blockBy(chat.a, chat.b);
        const left = Date.parse(String(res.body!.undo_until)) - Date.now();
        expect(left).toBeGreaterThan(low);
        expect(left).toBeLessThan(high);
      }
      // With no window at all, the first DELETE is already an unblock from the list.
      settings.undo = 0;
      const chat = await newMatchChat();
      const res = await blockBy(chat.a, chat.b);
      await call(chat.a, 'DELETE', `/v1/blocks/${String(res.body!.id)}`);
      expect(await stateOf(chat)).toMatchObject({ match: 'blocked', reason: 'blocked' });
    } finally {
      settings.undo = 6;
    }
  });

  test('the blocked list: newest first by cursor, signed main photo, a member deleted since keeps an unblockable row', async () => {
    const actor = await newMember();
    const [p, q] = [await newMember(), await newMember()];
    const [media] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${q}::uuid, 'photo', ${`test/p0484/${randomUUID()}`}, 'image/jpeg', 10, 'active',
              'match', 'approved', '{"review": {"key": "k", "mime": "image/jpeg"}}'::jsonb)
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${q}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
    await blockBy(actor, p);
    const toQ = await blockBy(actor, q);
    const first = await call(actor, 'GET', '/v1/me/blocked?limit=25');
    expect(first.status).toBe(200);
    const items = first.body!.items as Record<string, unknown>[];
    expect(items.map((item) => item.user_id)).toEqual([q, p]);
    expect(items[0]).toMatchObject({
      block_id: toQ.body!.id,
      photo_url: `https://signed.example/${media!.id}`,
      photo_url_expires_at: '2030-01-01T00:00:00.000Z',
    });
    expect(items[0]!.nickname).toMatch(/^Sb\d+x$/);
    expect(items[1]).toMatchObject({ photo_url: null, photo_url_expires_at: null });

    // A member deleted since: no name, no photo; the row stays and can still be unblocked.
    await worker.db.execute(
      sql`UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = ${q}::uuid`,
    );
    const after = await call(actor, 'GET', '/v1/me/blocked?limit=25');
    expect((after.body!.items as Record<string, unknown>[])[0]).toMatchObject({
      user_id: q,
      nickname: null,
      photo_url: null,
    });
    expect((await call(actor, 'DELETE', `/v1/blocks/${String(toQ.body!.id)}`)).status).toBe(204);
    const left = await call(actor, 'GET', '/v1/me/blocked?limit=25');
    expect((left.body!.items as Record<string, unknown>[]).map((item) => item.user_id)).toEqual([
      p,
    ]);
  });

  test('rule 12: the member blocked observes exactly what a member nobody blocked observes', async () => {
    // `blocked` is blocked by `blocker` (window over, then list-unblocked: everything final);
    // `plainOther` had a match with `plainActor` that ended by unmatch. Each probe is compared.
    const pair = await newMatchChat();
    const plain2 = await newMatchChat();
    const [blocker, blocked] = [pair.a, pair.b];
    const [plainActor, plainOther] = [plain2.a, plain2.b];
    const block = await blockBy(blocker, blocked);
    const blockId = String(block.body!.id);

    // Inside the window: the profile and the send already look like an unmatched pair's.
    await worker.db.execute(sql`SELECT * FROM unmatch(${plain2.match}::uuid, ${plainActor}::uuid)`);
    expect(await profileRows(blocked, blocker)).toBe(await profileRows(blocked, randomUUID()));
    expect(await sendAs(blocked, pair.conversation)).toEqual(
      await sendAs(plainOther, plain2.conversation),
    );

    // DELETE of the blocker's block id: the same 404 as an id that does not exist.
    expect(plain(await call(blocked, 'DELETE', `/v1/blocks/${blockId}`))).toEqual(
      plain(await call(plainOther, 'DELETE', `/v1/blocks/${randomUUID()}`)),
    );
    // Their own lists are both empty.
    expect(await call(blocked, 'GET', '/v1/me/blocked')).toEqual(
      await call(plainOther, 'GET', '/v1/me/blocked'),
    );

    // After the window, the blocker unblocks from the list: the irreversible effects are final.
    await windowOver(blockId);
    await call(blocker, 'DELETE', `/v1/blocks/${blockId}`);
    expect(await sendAs(blocked, pair.conversation)).toEqual(
      await sendAs(plainOther, plain2.conversation),
    );
    expect(plain(await call(blocked, 'DELETE', `/v1/blocks/${blockId}`))).toEqual(
      plain(await call(plainOther, 'DELETE', `/v1/blocks/${randomUUID()}`)),
    );
    // And the member blocked can block the blocker, as anyone can block anyone: 201.
    const back = await blockBy(blocked, blocker);
    const plainBack = await blockBy(plainOther, plainActor);
    expect([back.status, plainBack.status]).toEqual([201, 201]);
    expect(Object.keys(back.body!).sort()).toEqual(Object.keys(plainBack.body!).sort());
  });
});
