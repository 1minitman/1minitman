import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  createDatabase,
  deleteMessage,
  markRead,
  MessagingGuardError,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import {
  createConversationActions,
  postgresActionsStore,
  postgresChatReader,
  postgresSendStore,
} from './index';

// Read marking, settings, reactions and delete on PostgreSQL (MOD-08-API-07, P-0451; TRX-262), as
// the member through the store the API uses: migration 0087's mark_read() and delete_message(),
// and the member's own settings and reactions. Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'conversation actions on PostgreSQL (MOD-08-API-07)',
  () => {
    let database: Database;
    let admin: Database;
    const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    let n = 0;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    });
    afterAll(async () => {
      const mine = sql`(SELECT id FROM users WHERE email LIKE ${`act.${run}.%`})`;
      await admin.db.execute(sql`DELETE FROM message_client_ids WHERE sender_id IN ${mine}`);
      await admin.db.execute(sql`DELETE FROM messages WHERE sender_id IN ${mine}`);
      await admin.db.execute(
        sql`DELETE FROM conversations WHERE user_a IN ${mine} OR user_b IN ${mine}`,
      );
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`act.${run}.%`}`),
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
      VALUES (${`act.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
      return row!.id;
    };
    const conversation = async (x: string, y: string, state = 'open') => {
      const [a, b] = x < y ? [x, y] : [y, x];
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, ${state}::conversation_state_t)
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${row!.id}::uuid, ${a}::uuid), (${row!.id}::uuid, ${b}::uuid)`);
      return row!.id;
    };
    /** A message through the real send path, so the counters move as in production. */
    const send = async (conv: string, sender: string, body: string) => {
      const sent = await postgresSendStore(database).send(sender, {
        conversationId: conv,
        senderId: sender,
        clientMsgId: crypto.randomUUID(),
        kind: 'text',
        body,
        replyTo: null,
        effectKey: null,
        mediaIds: [],
        safetyVerdict: 'clean',
        safetyFlags: [],
        slotLimit: null,
      });
      if (!sent.ok) throw new Error(`send refused: ${sent.refusal}`);
      return sent.messageId;
    };
    const participant = async (conv: string, user: string) => {
      const [row] = await owner<{ unread: number; last: string | null; muted: Date | null }[]>`
      SELECT unread_count AS unread, last_read_message_id::text AS last, muted_until AS muted
        FROM conversation_participants WHERE conversation_id = ${conv}::uuid AND user_id = ${user}::uuid`;
      return row!;
    };
    const store = () => postgresActionsStore(database);

    test('mark_read: forward only, unread recounted, the other member’s watermark follows; foreign or outside refused', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const m1 = await send(conv, ada, 'one');
      const m2 = await send(conv, ada, 'two');
      await send(conv, me, 'mine');
      const m3 = await send(conv, ada, 'three');
      expect((await participant(conv, me)).unread).toBe(3);
      expect(await store().markRead(me, conv, m2)).toMatchObject({
        ok: true,
        moved: true,
        lastReadMessageId: m2,
      });
      expect(await participant(conv, me)).toMatchObject({ unread: 1, last: m2 });
      // Backwards stays put.
      expect(await store().markRead(me, conv, m1)).toMatchObject({
        ok: true,
        moved: false,
        lastReadMessageId: m2,
      });
      expect((await participant(conv, me)).last).toBe(m2);
      // The other member reads where I am through read_watermark() (0082).
      expect(await postgresChatReader(database).watermark(ada, conv)).toMatchObject({
        userId: me,
        lastReadMessageId: m2,
      });
      expect(await store().markRead(me, conv, m3)).toMatchObject({ moved: true });
      expect((await participant(conv, me)).unread).toBe(0);
      const elsewhere = await conversation(ada, await member());
      const foreign = await send(elsewhere, ada, 'x');
      expect(await store().markRead(me, conv, foreign)).toEqual({
        ok: false,
        refusal: 'message_not_in_conversation',
      });
      const stranger = await member();
      expect(await store().markRead(stranger, conv, m1)).toEqual({
        ok: false,
        refusal: 'not_participant',
      });
      expect(await store().readContext(stranger, conv)).toBeNull();
      expect(await store().readContext(me, conv)).toEqual({
        otherUserId: ada,
        state: 'open',
        readerSendsReceipts: true,
        blocked: false,
      });
    });

    test('readContext: the per-chat choice wins over user_settings; a block is seen', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      await admin.db.execute(sql`
      INSERT INTO user_settings (user_id, send_read_receipts) VALUES (${me}::uuid, false)
      ON CONFLICT (user_id) DO UPDATE SET send_read_receipts = false`);
      expect((await store().readContext(me, conv))!.readerSendsReceipts).toBe(false);
      await store().patchSettings(me, conv, { send_read_receipts: true });
      expect((await store().readContext(me, conv))!.readerSendsReceipts).toBe(true);
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${ada}::uuid, ${me}::uuid, 'chat_actions')`);
      expect((await store().readContext(me, conv))!.blocked).toBe(true);
    });

    test('settings: muted is infinity in the row and true on the wire; archive and receipts; only the own row', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      expect(
        await store().patchSettings(me, conv, {
          muted: true,
          archived: true,
          send_read_receipts: false,
        }),
      ).toBe(true);
      // The row holds 'infinity' (the driver reads it as an invalid date, so it is compared in SQL).
      const [inf] = await owner<{ forever: boolean }[]>`
        SELECT muted_until = 'infinity'::timestamptz AS forever FROM conversation_participants
         WHERE conversation_id = ${conv}::uuid AND user_id = ${me}::uuid`;
      expect(inf!.forever).toBe(true);
      const state = await postgresChatReader(database).participant(me, conv);
      expect(state).toMatchObject({ muted: true, archived: true, sendReadReceipts: false });
      expect(
        await store().patchSettings(me, conv, {
          muted: false,
          archived: false,
          send_read_receipts: null,
        }),
      ).toBe(true);
      expect(await postgresChatReader(database).participant(me, conv)).toMatchObject({
        muted: false,
        archived: false,
        sendReadReceipts: null,
      });
      // Ada's row is untouched, and a stranger has no row to write.
      expect((await participant(conv, ada)).muted).toBeNull();
      expect(await store().patchSettings(await member(), conv, { muted: true })).toBe(false);
    });

    test('reactions: set, replaced, removed; not writable when deleted, blocked, closed or read-only', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const msg = await send(conv, ada, 'react to me');
      const found = (await store().reactionTarget(me, msg))!;
      expect(found).toMatchObject({
        messageId: msg,
        conversationId: conv,
        otherUserId: ada,
        writable: true,
      });
      expect((await store().setReaction(me, found, '👍')).emoji).toBe('👍');
      expect((await store().setReaction(me, found, '🔥')).emoji).toBe('🔥');
      const [count] = await owner<{ n: number; emoji: string }[]>`
      SELECT count(*)::int AS n, max(emoji) AS emoji FROM message_reactions WHERE message_id = ${msg}::uuid`;
      expect(count).toEqual({ n: 1, emoji: '🔥' });
      expect(await store().removeReaction(me, found)).toBe(true);
      expect(await store().removeReaction(me, found)).toBe(false);
      // A stranger cannot read the message at all.
      expect(await store().reactionTarget(await member(), msg)).toBeNull();
      // Read-only, closed, blocked, deleted: readable but not writable.
      await owner`UPDATE conversation_participants SET read_only_reason = 'plan_lapsed' WHERE conversation_id = ${conv}::uuid AND user_id = ${me}::uuid`;
      expect((await store().reactionTarget(me, msg))!.writable).toBe(false);
      await owner`UPDATE conversation_participants SET read_only_reason = NULL WHERE conversation_id = ${conv}::uuid AND user_id = ${me}::uuid`;
      await admin.db.execute(
        sql`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}::uuid, ${ada}::uuid, 'chat_actions')`,
      );
      expect((await store().reactionTarget(me, msg))!.writable).toBe(false);
      const other = await member();
      const conv2 = await conversation(other, ada);
      const doomed = await send(conv2, ada, 'soon gone');
      expect((await store().deleteMessage(ada, doomed)).ok).toBe(true);
      expect((await store().reactionTarget(other, doomed))!.writable).toBe(false);
      await owner`UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'declined' WHERE id = ${conv2}::uuid`;
      const live = await send(await conversation(other, await member()), other, 'x');
      expect((await store().reactionTarget(other, live))!.writable).toBe(true);
    });

    test('rule 22: the same emoji again returns the stored reaction unchanged; another emoji replaces it', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const msg = await send(conv, ada, 'react twice');
      const found = (await store().reactionTarget(me, msg))!;
      const first = await store().setReaction(me, found, '👍');
      expect(first).toMatchObject({ emoji: '👍', replayed: false });
      await owner`UPDATE message_reactions SET created_at = created_at - interval '1 hour'
                   WHERE message_id = ${msg}::uuid`;
      const [stored] = await owner<{ at: string }[]>`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
          FROM message_reactions WHERE message_id = ${msg}::uuid`;
      const again = await store().setReaction(me, found, '👍');
      expect(again).toEqual({
        messageId: msg,
        userId: me,
        emoji: '👍',
        createdAt: stored!.at,
        replayed: true,
      });
      const replaced = await store().setReaction(me, found, '🔥');
      expect(replaced).toMatchObject({ emoji: '🔥', replayed: false });
      expect(replaced.createdAt > stored!.at).toBe(true);
      const [count] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM message_reactions WHERE message_id = ${msg}::uuid`;
      expect(count!.n).toBe(1);
    });

    test('delete: the sender once; the preview cleared when last; the other member’s unread lowered only when unread', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const first = await send(conv, me, 'first');
      const last = await send(conv, me, 'last');
      expect((await participant(conv, ada)).unread).toBe(2);
      expect(await store().deleteMessage(ada, last)).toEqual({
        ok: false,
        refusal: 'not_the_sender',
      });
      const done = await store().deleteMessage(me, last);
      expect(done).toMatchObject({ ok: true, deleted: true, conversationId: conv });
      expect((await store().deleteMessage(me, last)) as { deleted: boolean }).toMatchObject({
        deleted: false,
      });
      const [c] = await owner<
        { preview: string | null }[]
      >`SELECT last_message_preview AS preview FROM conversations WHERE id = ${conv}::uuid`;
      expect(c!.preview).toBeNull();
      expect((await participant(conv, ada)).unread).toBe(1);
      // Ada reads up to `first`; a later message stays unread. Deleting the read `first` leaves her
      // count at 1 (only an unread message lowers it), and the preview of the newer message stays.
      expect(await store().markRead(ada, conv, first)).toMatchObject({ moved: true });
      expect((await participant(conv, ada)).unread).toBe(0);
      await send(conv, me, 'third');
      expect((await participant(conv, ada)).unread).toBe(1);
      expect(await store().deleteMessage(me, first)).toMatchObject({ deleted: true });
      expect((await participant(conv, ada)).unread).toBe(1);
      const [c2] = await owner<
        { preview: string | null }[]
      >`SELECT last_message_preview AS preview FROM conversations WHERE id = ${conv}::uuid`;
      expect(c2!.preview).toBe('third');
      expect(await store().otherMember(me, conv)).toBe(ada);
      expect(await store().otherMember(await member(), conv)).toBeNull();
    });

    test('P-1032: a delete after a block, in a closed or a hidden conversation is 409 conversation_not_live, as a send is, and publishes no frame', async () => {
      const frames: { userId: string; type: string }[] = [];
      const actions = createConversationActions({
        store: store(),
        reader: postgresChatReader(database),
        entitlements: { resolve: () => Promise.resolve(null) } as unknown as EntitlementResolver,
        publish: (userId, frame) => {
          frames.push({ userId, type: frame.type });
          return Promise.resolve();
        },
        logger: createLogger('error'),
        reactionSet: () => Promise.resolve(null),
      });
      const answer = (memberId: string, messageId: string) =>
        actions.deleteMessage(memberId, messageId).then(
          () => 'deleted',
          (error: unknown) => (error instanceof ProblemError ? error.code : String(error)),
        );
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const mine = await send(conv, me, 'mine');
      const sendAfter = async () =>
        (
          await postgresSendStore(database).send(me, {
            conversationId: conv,
            senderId: me,
            clientMsgId: crypto.randomUUID(),
            kind: 'text',
            body: 'again',
            replyTo: null,
            effectKey: null,
            mediaIds: [],
            safetyVerdict: 'clean',
            safetyFlags: [],
            slotLimit: null,
          })
        ).ok;
      // Blocked either way: the delete refuses as the send does, and nothing is announced.
      await admin.db.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface)
        VALUES (${ada}::uuid, ${me}::uuid, 'chat_actions')`);
      expect(await sendAfter()).toBe(false);
      expect(await answer(me, mine)).toBe('conversation_not_live');
      expect(await store().deleteMessage(me, mine)).toEqual({ ok: false, refusal: 'not_live' });
      expect(frames).toEqual([]);
      const [kept] = await owner<{ deleted: boolean }[]>`
        SELECT deleted_at IS NOT NULL AS deleted FROM messages WHERE id = ${mine}::uuid`;
      expect(kept!.deleted).toBe(false);
      // Closed, and hidden by the sender: the same.
      const closed = await conversation(me, await member());
      const inClosed = await send(closed, me, 'closed soon');
      await admin.db.execute(sql`
        UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'unmatched'
         WHERE id = ${closed}::uuid`);
      expect(await answer(me, inClosed)).toBe('conversation_not_live');
      const hidden = await conversation(me, await member());
      const inHidden = await send(hidden, me, 'hidden soon');
      await admin.db.execute(sql`
        UPDATE conversation_participants SET hidden_at = now()
         WHERE conversation_id = ${hidden}::uuid AND user_id = ${me}::uuid`);
      expect(await answer(me, inHidden)).toBe('conversation_not_live');
      expect(frames).toEqual([]);
      // An open conversation still deletes and tells both.
      const open = await conversation(me, await member());
      const inOpen = await send(open, me, 'still open');
      expect(await answer(me, inOpen)).toBe('deleted');
      expect(frames.map((f) => f.type)).toEqual(['message.deleted', 'message.deleted']);
    });

    test('the definers refuse a member acting in another member’s name', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      const hers = await send(conv, ada, 'hers');
      // As me, naming Ada: neither her message is deleted nor her read position moved.
      await expect(
        withMemberTx(database, me, (tx) => deleteMessage(tx, { messageId: hers, userId: ada })),
      ).rejects.toBeInstanceOf(MessagingGuardError);
      await expect(
        withMemberTx(database, me, (tx) =>
          markRead(tx, { conversationId: conv, userId: ada, messageId: hers }),
        ),
      ).rejects.toBeInstanceOf(MessagingGuardError);
      const [row] = await owner<{ deleted: boolean }[]>`
        SELECT deleted_at IS NOT NULL AS deleted FROM messages WHERE id = ${hers}::uuid`;
      expect(row!.deleted).toBe(false);
      expect((await participant(conv, ada)).last).toBeNull();
    });
  },
);
