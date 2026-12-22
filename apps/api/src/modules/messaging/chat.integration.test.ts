import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { variantCardPhotoSigner } from '../discovery/infrastructure/card-ports';
import type { VariantSigner } from '../member-profile/infrastructure/variant-signer';
import type { OtherMemberRow } from './application/chat-ports';
import { containsPattern, postgresChatReader, postgresChatSigner } from './index';

// The chat reads on PostgreSQL (MOD-08-API-05, P-0449; rules 12 and 24; TRX-255), as the member, so
// 0071's participant policies and profiles_read decide every row; and the EXPLAIN checks of the
// list and the thread (plan-stable: own rows and ANALYZE in a rolled-back transaction, P-0444).
// Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'the chat reads on PostgreSQL (MOD-08-API-05)',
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
      const mine = sql`(SELECT id FROM users WHERE email LIKE ${`chat.${run}.%`})`;
      await admin.db.execute(sql`DELETE FROM messages WHERE sender_id IN ${mine}`);
      await admin.db.execute(
        sql`DELETE FROM conversations WHERE user_a IN ${mine} OR user_b IN ${mine}`,
      );
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`chat.${run}.%`}`),
        adminUrl,
      );
      await owner.end();
      await database.close();
      await admin.close();
    });

    const member = async (nickname: string, profile = true) => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`chat.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
      if (profile) {
        await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${row!.id}::uuid, ${nickname}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
      }
      return row!.id;
    };
    /** An open direct-spec conversation between two members, both participating. */
    const conversation = async (x: string, y: string, state = 'open', lastMinutesAgo = 0) => {
      const [a, b] = x < y ? [x, y] : [y, x];
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state, last_message_at, last_message_preview)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, ${state}::conversation_state_t,
              now() - make_interval(mins => ${lastMinutesAgo}::int), 'hi')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${row!.id}::uuid, ${a}::uuid), (${row!.id}::uuid, ${b}::uuid)`);
      return row!.id;
    };
    const message = async (
      conv: string,
      sender: string,
      body: string,
      minutesAgo: number,
      deleted = false,
    ) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO messages (conversation_id, sender_id, kind, body, created_at, deleted_at)
      VALUES (${conv}::uuid, ${sender}::uuid, 'text', ${deleted ? null : body},
              now() - make_interval(mins => ${minutesAgo}::int), ${deleted ? sql`now()` : null})
      RETURNING id::text AS id`);
      return row!.id;
    };
    const reader = () => postgresChatReader(database);

    test('the list: newest first, keyset pages, a placeholder when the other profile is hidden by RLS', async () => {
      const me = await member('Me');
      const ada = await member('Ada');
      const bo = await member('Bo');
      const hidden = await member('Hid');
      const newer = await conversation(me, ada, 'open', 1);
      const older = await conversation(me, bo, 'open', 5);
      const veiled = await conversation(me, hidden, 'open', 10);
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${hidden}::uuid`,
      );
      const first = await reader().list(me, undefined, 2);
      expect(first.map((r) => r.conversationId)).toEqual([newer, older]);
      expect(first[0]).toMatchObject({
        otherUserId: ada,
        otherNickname: 'Ada',
        muted: false,
        otherPhotoMediaId: null,
      });
      const rest = await reader().list(
        me,
        { key: first[1]!.sortKey, id: first[1]!.conversationId },
        5,
      );
      expect(rest.map((r) => [r.conversationId, r.otherNickname])).toEqual([[veiled, null]]);
      // Another member sees none of mine.
      expect(await reader().list(ada, undefined, 10)).toHaveLength(1);
    });

    test('the search: nicknames and bodies in my conversations, wildcards literal, deleted left out, one thread or 404', async () => {
      const me = await member('Searcher');
      const ada = await member('Adaeze');
      const bo = await member('Bo');
      const stranger = await member('Stranger');
      const withAda = await conversation(me, ada);
      const withBo = await conversation(me, bo);
      const theirs = await conversation(ada, stranger);
      await message(withAda, ada, 'meet at 50% off sale', 3);
      await message(withBo, bo, 'meet tomorrow', 2);
      await message(withBo, bo, 'meet deleted', 1, true);
      await message(theirs, stranger, 'meet secretly', 1);
      // A closed conversation of mine is not searched: neither its bodies nor the nickname.
      const ended = await conversation(me, await member('Meetclosed'));
      await message(ended, me, 'meet closed', 1);
      await admin.db.execute(sql`
        UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'declined'
         WHERE id = ${ended}::uuid`);
      // A conversation the caller has hidden is not searched either (body or nickname).
      const hidden = await conversation(me, await member('Meethidden'));
      await message(hidden, me, 'meet hidden', 1);
      await admin.db.execute(sql`
        UPDATE conversation_participants SET hidden_at = now()
         WHERE conversation_id = ${hidden}::uuid AND user_id = ${me}::uuid`);
      const meet = await reader().search(me, { pattern: containsPattern('meet'), limit: 10 });
      expect(meet!.map((h) => [h.matched, h.conversationId, h.messageBody])).toEqual([
        ['message', withBo, 'meet tomorrow'],
        ['message', withAda, 'meet at 50% off sale'],
      ]);
      const nick = await reader().search(me, { pattern: containsPattern('adae'), limit: 10 });
      expect(nick!.map((h) => [h.matched, h.otherNickname])).toEqual([['nickname', 'Adaeze']]);
      // `%` is literal: only the body that holds "50%" matches.
      expect(
        (await reader().search(me, { pattern: containsPattern('50%'), limit: 10 }))!,
      ).toHaveLength(1);
      expect(
        (await reader().search(me, { pattern: containsPattern('5_%'), limit: 10 }))!,
      ).toHaveLength(0);
      const one = await reader().search(me, {
        pattern: containsPattern('meet'),
        conversationId: withAda,
        limit: 10,
      });
      expect(one!.map((h) => h.conversationId)).toEqual([withAda]);
      expect(
        await reader().search(me, {
          pattern: containsPattern('meet'),
          conversationId: theirs,
          limit: 10,
        }),
      ).toBeNull();
      // Paging continues from the last hit.
      const page = await reader().search(me, { pattern: containsPattern('meet'), limit: 1 });
      const next = await reader().search(me, {
        pattern: containsPattern('meet'),
        after: { key: page![0]!.sortKey, id: page![0]!.sortId },
        limit: 5,
      });
      expect(next!.map((h) => h.conversationId)).toEqual([withAda]);
    });

    test('the thread and the media: mine only, newest first, attachments and reactions, deleted bodies kept as rows', async () => {
      const me = await member('Reader');
      const ada = await member('Ada2');
      const stranger = await member('Out');
      const conv = await conversation(me, ada);
      const m1 = await message(conv, ada, 'first', 3);
      const m2 = await message(conv, me, 'second', 2);
      const gone = await message(conv, ada, 'gone', 1, true);
      const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${ada}::uuid, 'chat_image', ${`c/${run}/${conv}`}, 'image/jpeg', 100, 'active')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
      SELECT conversation_id, id, created_at, ${media!.id}::uuid FROM messages WHERE id = ${m1}::uuid`);
      // An attachment on a deleted message is not listed in the media.
      const [goneMedia] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${ada}::uuid, 'chat_image', ${`c/${run}/${conv}/gone`}, 'image/jpeg', 100, 'active')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
      SELECT conversation_id, id, created_at, ${goneMedia!.id}::uuid FROM messages WHERE id = ${gone}::uuid`);
      await admin.db.execute(sql`
      INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
      SELECT conversation_id, id, created_at, ${me}::uuid, '👍' FROM messages WHERE id = ${m1}::uuid`);
      const page = await reader().thread(me, conv, undefined, 2);
      expect(page.map((m) => m.id)).toEqual([gone, m2]);
      expect(page[0]!.deletedAt).not.toBeNull();
      const older = await reader().thread(
        me,
        conv,
        { key: page[1]!.cursorKey, id: page[1]!.id },
        5,
      );
      expect(older.map((m) => m.id)).toEqual([m1]);
      expect(older[0]!.attachments).toEqual([
        { id: expect.any(String), mediaId: media!.id, ownerId: ada, position: 0 },
      ]);
      expect(older[0]!.reactions).toEqual([
        { messageId: m1, userId: me, emoji: '👍', createdAt: expect.stringMatching(/Z$/) },
      ]);
      // The partner's chat_image is in the media too, its owner from the message's sender: since
      // 0077 the member API cannot read another member's chat media row, so the read never joins it.
      const shared = await reader().media(me, conv, undefined, 5);
      expect(shared.map((r) => [r.mediaId, r.messageId, r.kind, r.ownerId])).toEqual([
        [media!.id, m1, 'text', ada],
      ]);
      expect(await reader().participant(me, conv)).toMatchObject({ state: 'open', unreadCount: 0 });
      // Not a participant: no participant row, no messages.
      expect(await reader().participant(stranger, conv)).toBeNull();
      expect(await reader().thread(stranger, conv, undefined, 5)).toEqual([]);
    });

    test('an attachment on a message whose sender was erased is left out of the thread and the media', async () => {
      const me = await member('Keeper');
      const ada = await member('Erased');
      const conv = await conversation(me, ada);
      const m1 = await message(conv, ada, 'photo', 1);
      const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${ada}::uuid, 'chat_image', ${`c/${run}/${conv}/erased`}, 'image/jpeg', 100, 'active')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
      SELECT conversation_id, id, created_at, ${media!.id}::uuid FROM messages WHERE id = ${m1}::uuid`);
      // Before the erasure the partner's photo is there.
      const before = await reader().thread(me, conv, undefined, 5);
      expect(before[0]!.attachments.map((a) => a.ownerId)).toEqual([ada]);
      expect((await reader().media(me, conv, undefined, 5)).map((r) => r.mediaId)).toEqual([
        media!.id,
      ]);
      // The erasure sets the sender to NULL (ON DELETE SET NULL): no owner, so no attachment.
      await admin.db.execute(sql`UPDATE messages SET sender_id = NULL WHERE id = ${m1}::uuid`);
      const after = await reader().thread(me, conv, undefined, 5);
      expect(after.map((m) => [m.id, m.attachments])).toEqual([[m1, []]]);
      expect(await reader().media(me, conv, undefined, 5)).toEqual([]);
    });

    test('the watermark: the other member when they send receipts; none in a request, when they do not, or when blocked', async () => {
      const me = await member('Gold');
      const ada = await member('Ada3');
      const conv = await conversation(me, ada);
      await admin.db.execute(sql`
      UPDATE conversation_participants SET last_read_at = now()
       WHERE conversation_id = ${conv}::uuid AND user_id = ${ada}::uuid`);
      expect(await reader().watermark(me, conv)).toMatchObject({
        userId: ada,
        lastReadAt: expect.stringMatching(/Z$/),
      });
      await admin.db.execute(sql`
      UPDATE conversation_participants SET send_read_receipts = false
       WHERE conversation_id = ${conv}::uuid AND user_id = ${ada}::uuid`);
      expect(await reader().watermark(me, conv)).toBeNull();
      await admin.db.execute(sql`
      UPDATE conversation_participants SET send_read_receipts = NULL
       WHERE conversation_id = ${conv}::uuid AND user_id = ${ada}::uuid`);
      await admin.db.execute(sql`
      INSERT INTO user_settings (user_id, send_read_receipts) VALUES (${ada}::uuid, false)
      ON CONFLICT (user_id) DO UPDATE SET send_read_receipts = false`);
      expect(await reader().watermark(me, conv)).toBeNull();
      await admin.db.execute(
        sql`UPDATE user_settings SET send_read_receipts = true WHERE user_id = ${ada}::uuid`,
      );
      expect(await reader().watermark(me, conv)).not.toBeNull();
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${ada}::uuid, ${me}::uuid, 'chat_actions')`);
      expect(await reader().watermark(me, conv)).toBeNull();
      const request = await conversation(me, await member('Req'), 'request');
      expect(await reader().watermark(me, request)).toBeNull();
    });

    test('EXPLAIN: the list and the thread go through their indexes, under the member and over the test’s own statistics', async () => {
      let plans: { list: string; thread: string } | undefined;
      class Rollback extends Error {}
      try {
        await owner.begin(async (tx) => {
          await tx`CREATE TEMP TABLE pair ON COMMIT DROP AS SELECT gen_random_uuid() AS id FROM generate_series(1, 40)`;
          await tx`INSERT INTO users (id, email, first_name, status, onboarding_step)
                 SELECT id, 'chatplan-' || id || '@example.invalid', 'Plan', 'active', 10 FROM pair`;
          await tx`CREATE TEMP TABLE convs ON COMMIT DROP AS
                 SELECT gen_random_uuid() AS id, least(a.id, b.id) AS ua, greatest(a.id, b.id) AS ub
                   FROM pair a JOIN pair b ON a.id < b.id LIMIT 300`;
          await tx`INSERT INTO conversations (id, kind, user_a, user_b, last_message_at)
                 SELECT id, 'direct_spec', ua, ub, now() FROM convs`;
          await tx`INSERT INTO conversation_participants (conversation_id, user_id)
                 SELECT id, ua FROM convs UNION ALL SELECT id, ub FROM convs`;
          await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at)
                 SELECT c.id, c.ua, 'm', now() - make_interval(secs => g)
                   FROM convs c CROSS JOIN generate_series(1, 20) g`;
          await tx`ANALYZE conversations`;
          await tx`ANALYZE conversation_participants`;
          await tx`ANALYZE messages`;
          const [one] = await tx<
            { ua: string; id: string }[]
          >`SELECT ua::text AS ua, id::text AS id FROM convs LIMIT 1`;
          await tx`SET LOCAL ROLE app_api`;
          await tx`SELECT set_config('app.user_id', ${one!.ua}, true)`;
          const text = (rows: { 'QUERY PLAN': string }[]) =>
            rows.map((r) => r['QUERY PLAN']).join('\n');
          plans = {
            list: text(
              await tx`EXPLAIN SELECT * FROM v_chat_list v WHERE v.user_id = ${one!.ua}::uuid
                                ORDER BY coalesce(v.last_message_at, 'epoch'::timestamptz) DESC, v.conversation_id DESC LIMIT 21`,
            ),
            thread: text(
              await tx`EXPLAIN SELECT m.id FROM messages m WHERE m.conversation_id = ${one!.id}::uuid
                                  ORDER BY m.created_at DESC, m.id DESC LIMIT 31`,
            ),
          };
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
      await owner`ANALYZE conversations`;
      await owner`ANALYZE conversation_participants`;
      await owner`ANALYZE messages`;
      expect(plans!.list).toContain('idx_cp_chat_list');
      expect(plans!.thread).toMatch(
        /idx_messages_thread|messages_\w+_conversation_id_created_at_idx/,
      );
    });

    test('P-0825 (GAP-MOD08-62): the list and search sign the other member’s shown main photo; a hidden profile, a block or a removed photo signs nothing', async () => {
      const variants: VariantSigner = {
        sign: ({ mediaId }) =>
          Promise.resolve({
            url: `https://media.test/${mediaId}`,
            mime_type: 'image/jpeg',
            expires_at: '2030-01-01T00:00:00.000Z',
          }),
      };
      const signer = postgresChatSigner(
        database,
        variants,
        variantCardPhotoSigner(database, variants),
      );
      /** A main photo as media.process and moderation leave it. */
      const mainPhoto = async (userId: string) => {
        const [row] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                    face_match, moderation_status)
          VALUES (${userId}::uuid, 'photo', ${`p/${run}/${crypto.randomUUID()}`}, 'image/jpeg',
                  100, 'active', 'match', 'approved')
          RETURNING id::text AS id`);
        await admin.db.execute(sql`
          INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
          VALUES (${userId}::uuid, ${row!.id}::uuid, 'photo', 1, true)`);
        return row!.id;
      };
      const signedPhotos = async (me: string) =>
        Promise.all(
          (await reader().list(me, undefined, 10)).map(async (r) => [
            r.otherNickname,
            r.otherPhotoMediaId
              ? await signer.photo({ userId: r.otherUserId, mediaId: r.otherPhotoMediaId })
              : null,
          ]),
        );
      const me = await member('Viewer');
      const ada = await member('Photoada');
      const photo = await mainPhoto(ada);
      await conversation(me, ada, 'open', 1);
      expect(await signedPhotos(me)).toEqual([['Photoada', `https://media.test/${photo}`]]);
      const found = await reader().search(me, { pattern: containsPattern('Photoada'), limit: 10 });
      expect(found?.map((r) => r.otherPhotoMediaId)).toEqual([photo]);
      // A hidden profile: the placeholder, with no photo.
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${ada}::uuid`,
      );
      expect(await signedPhotos(me)).toEqual([[null, null]]);
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = false WHERE user_id = ${ada}::uuid`,
      );
      // A removed photo: no id, so nothing to sign; and the cards' signer refuses it anyway.
      await admin.db.execute(
        sql`UPDATE media_assets SET status = 'deleted', deleted_at = now() WHERE id = ${photo}::uuid`,
      );
      expect(await signedPhotos(me)).toEqual([['Photoada', null]]);
      expect(await signer.photo({ userId: ada, mediaId: photo })).toBeNull();
      // A block, either way: the other member's profile and photo are not readable.
      const bo = await member('Photobo');
      await mainPhoto(bo);
      const blocked = await conversation(me, bo, 'open', 0);
      await admin.db.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${bo}::uuid, ${me}::uuid, 'chat_actions')`);
      const rows = await reader().list(me, undefined, 10);
      expect(rows.find((r) => r.conversationId === blocked)).toMatchObject({
        otherNickname: null,
        otherPhotoMediaId: null,
      });
      // Without storage, nothing is signed.
      expect(
        await postgresChatSigner(database, undefined).photo({ userId: ada, mediaId: photo }),
      ).toBeNull();
    });

    test('P-0837 (GAP-MOD08-63): the thread’s other member, nickname, main photo and verification while readable; a hidden, blocked or erased profile shows only the id', async () => {
      const me = await member('Reader');
      const ada = await member('Otherada');
      await admin.db.execute(
        sql`UPDATE users SET is_verified = true, verified_at = now() WHERE id = ${ada}::uuid`,
      );
      const [photo] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                  moderation_status)
        VALUES (${ada}::uuid, 'photo', ${`p/${run}/${crypto.randomUUID()}`}, 'image/jpeg', 100,
                'active', 'match', 'approved')
        RETURNING id::text AS id`);
      await admin.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${ada}::uuid, ${photo!.id}::uuid, 'photo', 1, true)`);
      const conv = await conversation(me, ada);
      expect(await reader().other(me, conv)).toEqual({
        matchId: null,
        userId: ada,
        nickname: 'Otherada',
        mainPhotoMediaId: photo!.id,
        isVerified: true,
      });
      // Ada reads me the same way; a stranger reads nothing.
      expect((await reader().other(ada, conv))?.userId).toBe(me);
      expect(await reader().other(await member('Stranger'), conv)).toBeNull();
      const placeholder: OtherMemberRow = {
        matchId: null,
        userId: ada,
        nickname: null,
        mainPhotoMediaId: null,
        isVerified: false,
      };
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${ada}::uuid`,
      );
      expect(await reader().other(me, conv)).toEqual(placeholder);
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = false WHERE user_id = ${ada}::uuid`,
      );
      await admin.db.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}::uuid, ${ada}::uuid, 'chat_actions')`);
      expect(await reader().other(me, conv)).toEqual(placeholder);
      // Erased: the profile is gone (MOD-16 erasure removes it); only the id is left.
      const bo = await member('Erasedbo');
      const withBo = await conversation(me, bo);
      await admin.db.execute(sql`DELETE FROM profiles WHERE user_id = ${bo}::uuid`);
      expect(await reader().other(me, withBo)).toEqual({
        matchId: null,
        userId: bo,
        nickname: null,
        mainPhotoMediaId: null,
        isVerified: false,
      });
    });

    test('P-0837 (GAP-MOD08-64): a match chat carries its match id in the list and the thread’s read; a Direct Spec chat none', async () => {
      const me = await member('Matcher');
      const ada = await member('Matchada');
      const [a, b] = me < ada ? [me, ada] : [ada, me];
      const [m] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
        RETURNING id::text AS id`);
      const [conv] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO conversations (kind, user_a, user_b, match_id, state, last_message_at)
        VALUES ('match', ${a}::uuid, ${b}::uuid, ${m!.id}::uuid, 'open', now())
        RETURNING id::text AS id`);
      await admin.db.execute(sql`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${conv!.id}::uuid, ${a}::uuid), (${conv!.id}::uuid, ${b}::uuid)`);
      const direct = await conversation(me, await member('Directbo'), 'open', 5);
      const listed = await reader().list(me, undefined, 10);
      expect(Object.fromEntries(listed.map((r) => [r.conversationId, r.matchId]))).toEqual({
        [conv!.id]: m!.id,
        [direct]: null,
      });
      expect((await reader().other(me, conv!.id))?.matchId).toBe(m!.id);
      expect((await reader().other(me, direct))?.matchId).toBeNull();
    });
  },
);
