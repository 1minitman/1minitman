import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  createDatabase,
  MessagingGuardError,
  recordMessageFailure,
  sendMessage,
  withMemberTx,
  type Database,
  type SendMessageInput,
} from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createLogger } from '../../platform/logger';
import { messageView, messageViews } from './application/chat';
import {
  bodyHash,
  createMessageSender,
  nullChatSigner,
  postgresChatReader,
  postgresDirectSpecStore,
  postgresSendStore,
} from './index';
import { mediaNotReady } from './infrastructure/media-readiness';

// The chat send on PostgreSQL (MOD-08-API-06, P-0450; TRX-257): migration 0084's send_message() and
// record_message_failure() called as the member, through the store the API uses. Idempotency under
// concurrency, the last slot raced, blocked and not live alike, restriction on a new thread only,
// media and effect checks, what moves with a message, and the failure row's hash. Every row is this
// run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'the chat send on PostgreSQL (MOD-08-API-06)',
  () => {
    let database: Database;
    let admin: Database;
    /** Reads what the admin login may not (conversations): the owner, read-only here. */
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    let n = 0;
    const effect = `fx_${run}`;
    const goldEffect = `fxg_${run}`;

    beforeAll(async () => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      await admin.db.execute(sql`
      INSERT INTO message_effects (key, label_key, animation_ref, min_role, is_active) VALUES
        (${effect}, 'fx', 'fx', 'BASIC', true), (${goldEffect}, 'fx', 'fx', 'SUPER', true)`);
    });
    afterAll(async () => {
      const mine = sql`(SELECT id FROM users WHERE email LIKE ${`send.${run}.%`})`;
      await admin.db.execute(sql`DELETE FROM message_failures WHERE sender_id IN ${mine}`);
      await admin.db.execute(sql`DELETE FROM message_client_ids WHERE sender_id IN ${mine}`);
      await admin.db.execute(sql`DELETE FROM messages WHERE sender_id IN ${mine}`);
      await admin.db.execute(
        sql`DELETE FROM conversations WHERE user_a IN ${mine} OR user_b IN ${mine}`,
      );
      await admin.db.execute(
        sql`DELETE FROM message_effects WHERE key IN (${effect}, ${goldEffect})`,
      );
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`send.${run}.%`}`),
        adminUrl,
      );
      await owner.end();
      await database.close();
      await admin.close();
    });

    const member = async () => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`send.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
      return row!.id;
    };
    const conversation = async (x: string, y: string, state = 'open') => {
      const [a, b] = x < y ? [x, y] : [y, x];
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, ${state}::conversation_state_t,
              ${state === 'closed' ? sql`now()` : null}, ${state === 'closed' ? 'declined' : null})
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${row!.id}::uuid, ${a}::uuid), (${row!.id}::uuid, ${b}::uuid)`);
      return row!.id;
    };
    const media = async (
      owner: string,
      kind: string,
      opts: { approved?: boolean; ms?: number } = {},
    ) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                moderation_status, duration_ms)
      VALUES (${owner}::uuid, ${kind}::media_kind_t, ${`s/${run}/${crypto.randomUUID()}`},
              ${kind === 'chat_voice' ? 'audio/ogg' : 'image/jpeg'}, 100, 'active',
              ${opts.approved === false ? 'pending' : 'approved'}::moderation_status_t,
              ${opts.ms ?? null}::int)
      RETURNING id::text AS id`);
      return row!.id;
    };
    const input = (
      conversationId: string,
      senderId: string,
      over: Partial<SendMessageInput> = {},
    ): SendMessageInput => ({
      conversationId,
      senderId,
      clientMsgId: crypto.randomUUID(),
      kind: 'text',
      body: 'hello there',
      replyTo: null,
      effectKey: null,
      mediaIds: [],
      safetyVerdict: 'clean',
      safetyFlags: [],
      slotLimit: 20,
      ...over,
    });
    const store = () => postgresSendStore(database);
    const refusal = async (memberId: string, value: SendMessageInput) => {
      const result = await store().send(memberId, value);
      return result.ok ? 'sent' : result.refusal;
    };

    test('a send: the message, the slot, the last-message columns and the other member’s unread count', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      expect(await store().context(me, conv)).toMatchObject({ otherUserId: ada, messageCount: 0 });
      const sent = await store().send(
        me,
        input(conv, me, {
          body: 'x'.repeat(130),
          safetyVerdict: 'warned',
          safetyFlags: ['move_app', 'a"b'],
        }),
      );
      expect(sent).toMatchObject({ ok: true, replayed: false });
      const [state] = await owner<Record<string, unknown>[]>`
      SELECT c.message_count, char_length(c.last_message_preview) AS preview, c.last_sender_id::text AS last,
             (SELECT holds_slot FROM conversation_participants WHERE conversation_id = c.id AND user_id = ${me}::uuid) AS slot,
             (SELECT unread_count FROM conversation_participants WHERE conversation_id = c.id AND user_id = ${ada}::uuid) AS unread,
             (SELECT unread_count FROM conversation_participants WHERE conversation_id = c.id AND user_id = ${me}::uuid) AS mine
        FROM conversations c WHERE c.id = ${conv}::uuid`;
      expect(state).toEqual({
        message_count: 1,
        preview: 120,
        last: me,
        slot: true,
        unread: 1,
        mine: 0,
      });
      const row = await postgresChatReader(database).message(
        ada,
        conv,
        (sent as { messageId: string }).messageId,
      );
      expect(row).toMatchObject({ senderId: me, safetyVerdict: 'warned' });
      // The flags are stored as sent; no read returns them (P-1032).
      const [stored] = await owner<{ flags: string[] }[]>`
        SELECT safety_flags AS flags FROM messages WHERE id = ${(sent as { messageId: string }).messageId}::uuid`;
      expect(stored!.flags).toEqual(['move_app', 'a"b']);
      expect((await store().context(me, conv))!.messageCount).toBe(1);
      // A stranger reads nothing of it.
      expect(await store().context(await member(), conv)).toBeNull();
    });

    test('P-1032: safety_flags is [] for the sender and the receiver in the send reply, the message.new frame and the thread; safety_verdict stays warned', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const frames: { userId: string; type: string; message: Record<string, unknown> }[] = [];
      const sender = createMessageSender({
        store: store(),
        reader: postgresChatReader(database),
        signer: nullChatSigner,
        entitlements: {
          resolve: () =>
            Promise.resolve({
              entitlements: { 'chat.full': true, 'chat.open_conversations': null },
            } as never),
        } as EntitlementResolver,
        abuse: {
          evaluate: () =>
            Promise.resolve({
              blocked: false,
              matches: [{ ruleId: 'r-warn', key: 'move_app', action: 'warn_receiver' }],
            } as never),
        },
        limit: () => Promise.resolve({ outcome: 'allowed' } as never),
        publish: (userId, frame) => {
          frames.push({
            userId,
            type: frame.type,
            message: (frame.data as { message: Record<string, unknown> }).message,
          });
          return Promise.resolve();
        },
        logger: createLogger('error'),
      });
      const reply = await sender.send(
        me,
        conv,
        { client_msg_id: crypto.randomUUID(), kind: 'text', body: 'text me elsewhere' },
        'en',
      );
      const shown = (m: { safety_verdict: unknown; safety_flags: unknown }) => ({
        verdict: m.safety_verdict,
        flags: m.safety_flags,
      });
      expect(shown(reply.message)).toEqual({ verdict: 'warned', flags: [] });
      expect(frames.map((f) => [f.userId, f.type, shown(f.message as never)])).toEqual([
        [ada, 'message.new', { verdict: 'warned', flags: [] }],
        [me, 'message.new', { verdict: 'warned', flags: [] }],
      ]);
      for (const viewer of [me, ada]) {
        const rows = await postgresChatReader(database).thread(viewer, conv, undefined, 10);
        const views = await messageViews(rows, nullChatSigner, viewer);
        expect(views.map(shown)).toEqual([{ verdict: 'warned', flags: [] }]);
      }
      // Stored as matched: the filter's record, never shown.
      const [stored] = await owner<{ flags: string[] }[]>`
        SELECT safety_flags AS flags FROM messages WHERE id = ${reply.message.id}::uuid`;
      expect(stored!.flags).toEqual(['move_app']);
    });

    test('rule 22: a repeat returns the original; two at once write one message; a key reused elsewhere is refused', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const other = await conversation(me, await member());
      const once = input(conv, me);
      const first = await store().send(me, once);
      const again = await store().send(me, once);
      expect(again).toEqual({ ...first, replayed: true } as never);
      const racing = input(conv, me);
      const both = await Promise.all([store().send(me, racing), store().send(me, racing)]);
      expect(both.map((r) => (r.ok ? r.replayed : r.refusal)).sort()).toEqual([false, true]);
      const [count] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${conv}::uuid`);
      expect(count!.n).toBe(2);
      expect(await refusal(me, { ...once, conversationId: other })).toBe('client_id_reused');
    });

    test('rule 20: blocked and not live answer alike; a stranger is not a participant', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${ada}::uuid, ${me}::uuid, 'chat_actions')`);
      expect(await refusal(me, input(conv, me))).toBe('not_live');
      const bo = await member();
      expect(await refusal(bo, input(await conversation(bo, await member(), 'closed'), bo))).toBe(
        'not_live',
      );
      const ro = await conversation(bo, await member());
      await admin.db.execute(sql`
      UPDATE conversation_participants SET read_only_reason = 'plan_lapsed'
       WHERE conversation_id = ${ro}::uuid AND user_id = ${bo}::uuid`);
      expect(await refusal(bo, input(ro, bo))).toBe('not_live');
      // Hidden by the sender (they deleted the chat on their side): not live for them either.
      const hidden = await conversation(bo, await member());
      await admin.db.execute(sql`
      UPDATE conversation_participants SET hidden_at = now()
       WHERE conversation_id = ${hidden}::uuid AND user_id = ${bo}::uuid`);
      expect(await refusal(bo, input(hidden, bo))).toBe('not_live');
      const stranger = await member();
      expect(await refusal(stranger, input(conv, stranger))).toBe('not_participant');
      // Nothing of a refused send is left behind, not even its idempotency key.
      const [keys] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM message_client_ids WHERE sender_id IN (${me}::uuid, ${bo}::uuid, ${stranger}::uuid)`);
      expect(keys!.n).toBe(0);
    });

    test('P-1019 (0296): a banned or suspended peer is answered as a block; a restricted or deletion-pending one still gets the message', async () => {
      const outcome = async (status: string) => {
        const me = await member();
        const peer = await member();
        const conv = await conversation(me, peer);
        await admin.db.execute(sql`
        UPDATE users SET status = ${status}::account_status_t,
               deletion_scheduled_for = CASE WHEN ${status} = 'deletion_pending'
                                             THEN now() + interval '14 days' END
         WHERE id = ${peer}::uuid`);
        return refusal(me, input(conv, me));
      };
      expect({
        banned: await outcome('banned'),
        suspended: await outcome('suspended'),
        restricted: await outcome('restricted'),
        deletionPending: await outcome('deletion_pending'),
        active: await outcome('active'),
      }).toEqual({
        banned: 'not_live',
        suspended: 'not_live',
        restricted: 'sent',
        deletionPending: 'sent',
        active: 'sent',
      });
    });

    test('rules 8 and 13: the last slot is taken once under a race; a restriction stops new threads, not replies', async () => {
      const me = await member();
      const held = await conversation(me, await member());
      expect(await refusal(me, input(held, me, { slotLimit: 1 }))).toBe('sent');
      const full = await conversation(me, await member());
      expect(await refusal(me, input(full, me, { slotLimit: 1 }))).toBe('conversation_limit');
      // A reply where the slot is held passes at the limit; Gold (null) is unlimited.
      expect(await refusal(me, input(held, me, { slotLimit: 1 }))).toBe('sent');
      expect(await refusal(me, input(full, me, { slotLimit: null }))).toBe('sent');
      // Two new threads racing for the one slot left: exactly one wins.
      const racer = await member();
      const [c1, c2] = [
        await conversation(racer, await member()),
        await conversation(racer, await member()),
      ];
      const raced = await Promise.all([
        refusal(racer, input(c1, racer, { slotLimit: 1 })),
        refusal(racer, input(c2, racer, { slotLimit: 1 })),
      ]);
      expect(raced.sort()).toEqual(['conversation_limit', 'sent']);
      // A slot in a closed conversation no longer counts.
      await admin.db.execute(sql`
      UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'declined'
       WHERE id IN (${c1}::uuid, ${c2}::uuid)`);
      expect(
        await refusal(
          racer,
          input(await conversation(racer, await member()), racer, { slotLimit: 1 }),
        ),
      ).toBe('sent');
      // Restricted from new conversations: a new thread is refused, a reply is not.
      await admin.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at)
      VALUES (${me}::uuid, 'restricted', '{new_conversations}', 'moderator', 'test',
              now() - interval '1 minute')`);
      expect(
        await refusal(me, input(await conversation(me, await member()), me, { slotLimit: null })),
      ).toBe('restricted');
      expect(await refusal(me, input(held, me))).toBe('sent');
    });

    // P-1069 (TRX-845; P-1068 survey): a request accept takes its slot through the same
    // acquire_conversation_slot() as a first send, under the member's `chat.slots` lock (0084:82).
    test('rules 8 and 13: a request accept and a first send racing for the last slot: one takes it, the other is conversation_limit (P-1069)', async () => {
      const me = await member();
      const sender = await member();
      const request = await conversation(sender, me, 'request');
      const [dm] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status, expires_at)
      VALUES (${request}::uuid, ${sender}::uuid, ${me}::uuid, 'direct_spec', 'A synthetic note',
              'pending', now() + interval '14 days')
      RETURNING id::text AS id`);
      const chat = await conversation(me, await member());
      const raced = await Promise.all([
        refusal(me, input(chat, me, { slotLimit: 1 })),
        postgresDirectSpecStore(database)
          .accept(me, dm!.id, 1)
          .then((r) => (r.ok ? 'accepted' : r.refusal)),
      ]);
      const [held] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conversation_participants
       WHERE user_id = ${me}::uuid AND holds_slot`;
      expect({
        refused: raced.filter((r) => r === 'conversation_limit').length,
        won: raced.filter((r) => r === 'sent' || r === 'accepted').length,
        slots: held!.n,
      }).toEqual({ refused: 1, won: 1, slots: 1 });
    });

    test('acquire_conversation_slot(): true when taken, false when held, 53400 at the limit, the member’s own only', async () => {
      const me = await member();
      const first = await conversation(me, await member());
      const second = await conversation(me, await member());
      const acquire = (conv: string, user: string, limit: number | null) =>
        withMemberTx(database, me, async (tx) => {
          const [row] = await tx.execute<{ taken: boolean }>(
            sql`SELECT acquire_conversation_slot(${conv}::uuid, ${user}::uuid, ${limit}::int) AS taken`,
          );
          return row!.taken;
        });
      expect(await acquire(first, me, 1)).toBe(true);
      expect(await acquire(first, me, 1)).toBe(false);
      await expect(acquire(second, me, 1)).rejects.toMatchObject({
        cause: { code: '53400', message: 'conversation limit' },
      });
      expect(await acquire(second, me, null)).toBe(true);
      // Not a participant, and another member's name: refused.
      await expect(
        acquire(await conversation(await member(), await member()), me, null),
      ).rejects.toMatchObject({
        cause: { code: '42501', message: 'not a participant' },
      });
      await expect(acquire(first, await member(), null)).rejects.toMatchObject({
        cause: { code: '42501', message: 'actor mismatch' },
      });
      // A first send in a conversation whose slot is already held takes nothing more and passes the limit.
      expect(await refusal(me, input(first, me, { slotLimit: 1 }))).toBe('sent');
    });

    test('media, replies and effects: only the sender’s own approved media of the kind, a reply in this thread, an effect the role meets', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const elsewhere = await conversation(ada, await member());
      const image = await media(me, 'chat_image');
      expect(
        await refusal(me, input(conv, me, { kind: 'image', body: null, mediaIds: [image] })),
      ).toBe('sent');
      const [att] = await admin.db.execute<{ position: number }>(sql`
      SELECT position FROM message_attachments WHERE media_id = ${image}::uuid`);
      expect(att!.position).toBe(0);
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'image',
            body: null,
            mediaIds: [await media(ada, 'chat_image')],
          }),
        ),
      ).toBe('media_not_usable');
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'image',
            body: null,
            mediaIds: [await media(me, 'chat_image', { approved: false })],
          }),
        ),
      ).toBe('media_not_usable');
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'image',
            body: null,
            mediaIds: [await media(me, 'chat_voice', { ms: 1000 })],
          }),
        ),
      ).toBe('media_not_usable');
      expect(
        await refusal(me, input(conv, me, { kind: 'image', body: null, mediaIds: [image, image] })),
      ).toBe('media_not_usable');
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'image',
            body: null,
            mediaIds: Array.from({ length: 11 }, () => image),
          }),
        ),
      ).toBe('too_many_images');
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'voice',
            body: null,
            mediaIds: [await media(me, 'chat_voice', { ms: 60000 })],
          }),
        ),
      ).toBe('sent');
      expect(
        await refusal(
          me,
          input(conv, me, {
            kind: 'voice',
            body: null,
            mediaIds: [await media(me, 'chat_voice', { ms: 60001 })],
          }),
        ),
      ).toBe('voice_too_long');
      expect(await refusal(me, input(conv, me, { kind: 'image', body: null, mediaIds: [] }))).toBe(
        'media_not_usable',
      );
      expect(await refusal(me, input(conv, me, { kind: 'voice', body: null, mediaIds: [] }))).toBe(
        'media_not_usable',
      );
      const [theirs] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO messages (conversation_id, sender_id, body) VALUES (${elsewhere}::uuid, ${ada}::uuid, 'x')
      RETURNING id::text AS id`);
      expect(await refusal(me, input(conv, me, { replyTo: theirs!.id }))).toBe('reply_not_found');
      const own = await store().send(me, input(conv, me));
      expect(
        await refusal(me, input(conv, me, { replyTo: (own as { messageId: string }).messageId })),
      ).toBe('sent');
      expect(await refusal(me, input(conv, me, { effectKey: effect }))).toBe('sent');
      expect(await refusal(me, input(conv, me, { effectKey: goldEffect }))).toBe(
        'effect_not_allowed',
      );
      expect(await refusal(me, input(conv, me, { effectKey: `none_${run}` }))).toBe(
        'effect_not_allowed',
      );
    });

    test('rule 11: an effect must be an active message_effects row whose min_role the sender meets', async () => {
      const me = await member();
      const conv = await conversation(me, await member());
      const inactive = `fxi_${run}`;
      await admin.db.execute(sql`
        INSERT INTO message_effects (key, label_key, animation_ref, min_role, is_active)
        VALUES (${inactive}, 'fx', 'fx', 'BASIC', false)`);
      try {
        expect(await refusal(me, input(conv, me, { effectKey: effect }))).toBe('sent');
        // Inactive, above the sender's role, or no such row: one refusal, nothing written.
        for (const key of [inactive, goldEffect, `none_${run}`]) {
          expect(await refusal(me, input(conv, me, { effectKey: key }))).toBe('effect_not_allowed');
        }
        const [count] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${conv}::uuid`;
        expect(count!.n).toBe(1);
        // Switched back on, the same effect is sent.
        await admin.db.execute(
          sql`UPDATE message_effects SET is_active = true WHERE key = ${inactive}`,
        );
        expect(await refusal(me, input(conv, me, { effectKey: inactive }))).toBe('sent');
      } finally {
        await admin.db.execute(sql`DELETE FROM messages WHERE conversation_id = ${conv}::uuid`);
        await admin.db.execute(sql`DELETE FROM message_effects WHERE key = ${inactive}`);
      }
    });

    test('rule 23: a body with a link or markup is stored and shown byte for byte as text, with no link fields', async () => {
      const me = await member();
      const conv = await conversation(me, await member());
      const body =
        'See https://example.test/a?b=1&c=2 or www.example.test <b>bold</b> [x](http://x.test) <script>alert(1)</script> &amp; 💬';
      const sent = await store().send(me, input(conv, me, { body }));
      expect(sent).toMatchObject({ ok: true });
      const id = (sent as { messageId: string }).messageId;
      const [stored] = await owner<{ body: string }[]>`
        SELECT body FROM messages WHERE id = ${id}::uuid`;
      expect(stored!.body).toBe(body);
      const row = await postgresChatReader(database).message(me, conv, id);
      const view = messageView(row!, new Map());
      expect(view.body).toBe(body);
      // The contract's message has these fields and no other: no link, preview or markup field.
      expect(Object.keys(view).sort()).toEqual(
        [
          'attachments',
          'body',
          'conversation_id',
          'created_at',
          'deleted_at',
          'effect_key',
          'id',
          'kind',
          'meetup_id',
          'reactions',
          'reply_to_id',
          'safety_flags',
          'safety_verdict',
          'sender_id',
        ].sort(),
      );
    });

    test('GAP-MOD08-58 and GAP-MOD08-25: an uploaded chat_image or chat_voice that media.process has not handled is refused, and nothing is sent', async () => {
      const me = await member();
      const conv = await conversation(me, await member());
      for (const [kind, msgKind, mime] of [
        ['chat_image', 'image', 'image/jpeg'],
        ['chat_voice', 'voice', 'audio/mp4'],
      ] as const) {
        for (const status of ['quarantine', 'processing']) {
          const [row] = await admin.db.execute<{ id: string }>(sql`
            INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                      moderation_status)
            VALUES (${me}::uuid, ${kind}::media_kind_t, ${`s/${run}/${crypto.randomUUID()}`},
                    ${mime}, 100, ${status}::media_status_t, 'pending')
            RETURNING id::text AS id`);
          expect(
            await refusal(me, input(conv, me, { kind: msgKind, body: null, mediaIds: [row!.id] })),
          ).toBe('media_not_usable');
        }
        // Moderation already approved (and, for voice, a stored duration and transcript): only
        // the status clause stands between a 'processing' asset and a sent message.
        const [approved] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                    moderation_status, duration_ms, transcript)
          VALUES (${me}::uuid, ${kind}::media_kind_t, ${`s/${run}/${crypto.randomUUID()}`},
                  ${mime}, 100, 'processing', 'approved',
                  ${msgKind === 'voice' ? 4000 : null}, ${msgKind === 'voice' ? 'hello' : null})
          RETURNING id::text AS id`);
        expect(
          await refusal(
            me,
            input(conv, me, { kind: msgKind, body: null, mediaIds: [approved!.id] }),
          ),
        ).toBe('media_not_usable');
      }
      const [count] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${conv}::uuid`;
      expect(count!.n).toBe(0);
    });

    test('GAP-MOD08-67 (P-0862): mediaNotReady is true for the sender’s own chat media still on its way (processing, moderation pending or flagged, a voice note without its transcript), false for a ready one, a rejected one, another member’s or another kind', async () => {
      const me = await member();
      const ada = await member();
      const asset = async (
        owner: string,
        over: { kind?: string; status?: string; moderation?: string; transcript?: string | null },
      ) => {
        const kind = over.kind ?? 'chat_image';
        const voice = kind === 'chat_voice';
        const [row] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                    moderation_status, duration_ms, transcript, face_match)
          VALUES (${owner}::uuid, ${kind}::media_kind_t, ${`s/${run}/${crypto.randomUUID()}`},
                  ${voice ? 'audio/mp4' : 'image/jpeg'}, 100,
                  ${over.status ?? 'active'}::media_status_t,
                  ${over.moderation ?? 'approved'}::moderation_status_t, ${voice ? 4000 : null},
                  ${voice ? (over.transcript === undefined ? 'hello' : over.transcript) : null},
                  ${kind === 'photo' ? 'match' : 'pending'}::face_match_t)
          RETURNING id::text AS id`);
        return row!.id;
      };
      const notReady = async (id: string) => store().mediaNotReady(me, [id]);
      // Still on its way: 409.
      expect(await notReady(await asset(me, { status: 'processing' }))).toBe(true);
      expect(await notReady(await asset(me, { status: 'quarantine', moderation: 'pending' }))).toBe(
        true,
      );
      expect(await notReady(await asset(me, { moderation: 'pending' }))).toBe(true);
      expect(await notReady(await asset(me, { moderation: 'flagged' }))).toBe(true);
      expect(await notReady(await asset(me, { kind: 'chat_voice', transcript: null }))).toBe(true);
      // Ready, or never sendable (the definer's 422): false.
      expect(await notReady(await asset(me, {}))).toBe(false);
      expect(await notReady(await asset(me, { kind: 'chat_voice' }))).toBe(false);
      expect(await notReady(await asset(me, { status: 'rejected', moderation: 'rejected' }))).toBe(
        false,
      );
      expect(await notReady(await asset(me, { moderation: 'rejected' }))).toBe(false);
      // A rejected voice note with no transcript is never sendable: 422, not a retry.
      expect(
        await notReady(
          await asset(me, { kind: 'chat_voice', moderation: 'rejected', transcript: null }),
        ),
      ).toBe(false);
      expect(
        await notReady(
          await asset(me, { kind: 'chat_voice', status: 'rejected', transcript: null }),
        ),
      ).toBe(false);
      const adas = await asset(ada, { status: 'processing' });
      expect(await notReady(adas)).toBe(false);
      // Not by the own-read policy alone: the helper names the sender itself, so another member's
      // asset still on its way is no 409 (no existence oracle) even where the row can be read.
      const unscoped = (memberId: string) =>
        admin.db.transaction((tx) =>
          mediaNotReady(tx, memberId, [adas], ['chat_image', 'chat_voice']),
        );
      expect(await unscoped(ada)).toBe(true);
      expect(await unscoped(me)).toBe(false);
      expect(await notReady(await asset(me, { kind: 'voice_intro', moderation: 'pending' }))).toBe(
        false,
      );
      // One not ready among ready ones is enough.
      const ready = await asset(me, {});
      const waiting = await asset(me, { moderation: 'pending' });
      expect(await store().mediaNotReady(me, [ready, waiting])).toBe(true);
      expect(await store().mediaNotReady(me, [])).toBe(false);
    });

    test('P-0804: voiceTranscript reads the sender’s own chat voice note’s stored transcript, nothing of another member’s or of another kind', async () => {
      const me = await member();
      const ada = await member();
      const note = async (owner: string, kind: string, transcript: string | null) => {
        const [row] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                    moderation_status, duration_ms, transcript)
          VALUES (${owner}::uuid, ${kind}::media_kind_t, ${`s/${run}/${crypto.randomUUID()}`},
                  'audio/mp4', 100, 'active', 'approved', 4000, ${transcript})
          RETURNING id::text AS id`);
        return row!.id;
      };
      expect(await store().voiceTranscript(me, await note(me, 'chat_voice', 'see you at 6'))).toBe(
        'see you at 6',
      );
      expect(await store().voiceTranscript(me, await note(me, 'chat_voice', null))).toBeNull();
      expect(await store().voiceTranscript(me, await note(ada, 'chat_voice', 'theirs'))).toBeNull();
      expect(
        await store().voiceTranscript(me, await note(me, 'voice_intro', 'an intro')),
      ).toBeNull();
    });

    test('the definer’s own guards: another member, a blocked verdict, a kind not sent here', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      // Ada already holds her slot, so only send_message()'s own guard stands between me and a
      // message in her name (the slot function's guard is not reached).
      await admin.db.execute(sql`
        UPDATE conversation_participants SET holds_slot = true, slot_acquired_at = now()
         WHERE conversation_id = ${conv}::uuid AND user_id = ${ada}::uuid`);
      await expect(
        withMemberTx(database, me, (tx) => sendMessage(tx, input(conv, ada))),
      ).rejects.toBeInstanceOf(MessagingGuardError);
      await expect(
        store().send(me, input(conv, me, { safetyVerdict: 'blocked' as never })),
      ).rejects.toThrow();
      await expect(
        store().send(me, input(conv, me, { kind: 'system' as never })),
      ).rejects.toThrow();
    });

    test('rule 15: the failure row holds a hash, never the body; a retry counts; a later success resolves it', async () => {
      const me = await member();
      const conv = await conversation(me, await member());
      const client = crypto.randomUUID();
      const failure = {
        senderId: me,
        conversationId: conv,
        clientMsgId: client,
        reason: 'rate_limited' as const,
        ruleIds: [],
        bodyHash: bodyHash('my secret words'),
      };
      await store().recordFailure(me, failure);
      await store().recordFailure(me, { ...failure, reason: 'safety_filter' });
      const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT reason::text AS reason, retry_count, encode(body_hash, 'hex') AS hash, resolution
        FROM message_failures WHERE sender_id = ${me}::uuid AND client_msg_id = ${client}::uuid`);
      expect(row).toEqual({
        reason: 'safety_filter',
        retry_count: 1,
        hash: Buffer.from(bodyHash('my secret words')!).toString('hex'),
        resolution: null,
      });
      const [columns] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_name = 'message_failures' AND column_name IN ('body', 'text')`);
      expect(columns!.n).toBe(0);
      expect(await refusal(me, input(conv, me, { clientMsgId: client }))).toBe('sent');
      const [resolved] = await admin.db.execute<{ resolution: string | null }>(sql`
      SELECT resolution FROM message_failures WHERE sender_id = ${me}::uuid AND client_msg_id = ${client}::uuid`);
      expect(resolved!.resolution).toBe('sent');
      // The retry count stops at 20: the first record and 21 repeats (without the cap the 21st
      // repeat would write 21, which the table's CHECK refuses).
      const capped = { ...failure, clientMsgId: crypto.randomUUID() };
      for (let i = 0; i < 22; i += 1) await store().recordFailure(me, capped);
      const [cap] = await admin.db.execute<{ retry_count: number }>(sql`
      SELECT retry_count FROM message_failures
       WHERE sender_id = ${me}::uuid AND client_msg_id = ${capped.clientMsgId}::uuid`);
      expect(cap!.retry_count).toBe(20);
      // Another member's conversation, or another member's name: refused.
      const foreign = await conversation(await member(), await member());
      expect(
        await withMemberTx(database, me, (tx) =>
          recordMessageFailure(tx, {
            ...failure,
            clientMsgId: crypto.randomUUID(),
            conversationId: foreign,
          }),
        ),
      ).toBe(false);
      await expect(
        withMemberTx(database, me, (tx) =>
          recordMessageFailure(tx, { ...failure, senderId: conv }),
        ),
      ).rejects.toBeInstanceOf(MessagingGuardError);
    });
  },
);
