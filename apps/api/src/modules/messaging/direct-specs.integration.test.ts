import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { postgresDirectSpecStore } from './index';

// MOD-08-API-08 (P-0452) on PostgreSQL: the Direct Spec store as the member, under 0071's
// `dm_requests_member_read` and `profiles_read`. The functions' own rules are packages/db's
// direct-specs.test.ts; this file covers the store's reads and that its writes reach them.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)(
  'the Direct Spec store on PostgreSQL (MOD-08-API-08)',
  () => {
    let database: Database;
    let admin: Database;
    const members: string[] = [];

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    });
    afterAll(async () => {
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE id IN ${members}`),
        adminUrl!,
      );
      await database.close();
      await admin.close();
    });

    let n = 0;
    const newMember = async () => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`ds.${run}.${n}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER', true, now())
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Ds${n}x`}, current_date - interval '30 years 2 days', 'woman', 'men', 'long_term')`);
      members.push(row!.id);
      return row!.id;
    };
    const store = () => postgresDirectSpecStore(database);
    const send = async (sender: string, target: string, filtered = false) => {
      const sent = await store().send(sender, {
        senderId: sender,
        targetId: target,
        note: `A note ${n}`,
        promptAnswerId: null,
        spamScore: null,
        filtered,
        weekLimit: null,
        abroadLimit: null,
        expiryDays: 14,
      });
      if (!sent.ok) throw new Error(`send refused: ${sent.refusal}`);
      return sent;
    };

    test('the inbox: my requests in the list asked, newest first, paged by an exact cursor', async () => {
      const me = await newMember();
      const [a, b, c, hidden, expired] = await Promise.all([1, 2, 3, 4, 5].map(() => newMember()));
      const first = await send(a!, me);
      const second = await send(b!, me);
      const filtered = await send(c!, me, true);
      await send(hidden!, me);
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended' WHERE user_id = ${hidden!}::uuid`,
      );
      const old = await send(expired!, me);
      await admin.db.execute(
        sql`UPDATE dm_requests SET expires_at = now() - interval '1 minute' WHERE id = ${old.id}::uuid`,
      );
      // The same millisecond, different microseconds: the cursor carries microseconds.
      await admin.db.execute(sql`
      UPDATE dm_requests SET created_at = CASE WHEN id = ${first.id}::uuid
                                               THEN TIMESTAMPTZ '2026-12-12 09:00:00.000100+00'
                                               ELSE TIMESTAMPTZ '2026-12-12 09:00:00.000400+00' END
       WHERE id IN (${first.id}::uuid, ${second.id}::uuid)`);
      const pending = await store().inbox(me, 'pending', undefined, 10);
      expect(pending.map((row) => row.id)).toEqual([second.id, first.id]);
      expect(pending[0]).toMatchObject({
        kind: 'direct_spec',
        status: 'pending',
        isCrossBorder: false,
        cursorKey: '1797066000000400',
        sender: { userId: b, isVerified: true, age: 30, mainPhotoMediaId: null },
      });
      const page = await store().inbox(me, 'pending', undefined, 1);
      const rest = await store().inbox(
        me,
        'pending',
        { key: page[0]!.cursorKey, id: page[0]!.id },
        10,
      );
      expect(rest.map((row) => row.id)).toEqual([first.id]);
      expect((await store().inbox(me, 'filtered', undefined, 10)).map((row) => row.id)).toEqual([
        filtered.id,
      ]);
      // Another member sees none of mine.
      expect(await store().inbox(a!, 'pending', undefined, 10)).toEqual([]);
    });

    test('answering: the context is the recipient’s only; accept and decline reach the functions; today’s slots count', async () => {
      const me = await newMember();
      const [a, b] = [await newMember(), await newMember()];
      const one = await send(a, me);
      const two = await send(b, me);
      expect(await store().answerContext(me, one.id)).toEqual({
        senderId: a,
        conversationId: one.conversationId,
      });
      expect(await store().answerContext(a, one.id)).toBeNull();
      expect(await store().openedToday(me)).toBe(0);
      expect(await store().accept(me, one.id, null)).toEqual({
        ok: true,
        conversationId: one.conversationId,
      });
      expect(await store().openedToday(me)).toBe(1);
      expect(await store().decline(me, two.id)).toEqual({
        ok: true,
        conversationId: two.conversationId,
      });
      expect(await store().decline(me, two.id)).toEqual({ ok: false, refusal: 'not_pending' });
      expect(await store().config('dm_request.expiry_days')).toBe(14);
    });
  },
);
