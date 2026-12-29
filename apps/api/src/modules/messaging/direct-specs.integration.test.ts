import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createDirectSpecs, nullChatSigner, postgresDirectSpecStore, requestsCodec } from './index';
import { RECENT_ANSWER_DAYS } from './domain/spam-score';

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
    const send = async (
      sender: string,
      target: string,
      filtered = false,
      spamScore: number | null = null,
    ) => {
      const sent = await store().send(sender, {
        senderId: sender,
        targetId: target,
        note: `A note ${n}`,
        promptAnswerId: null,
        spamScore,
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

    test('rules 13 and 16: a restricted sender is refused; the week’s 21st Direct Spec is refused, the 20th is not', async () => {
      const raw = (sender: string, target: string, weekLimit: number | null) =>
        store().send(sender, {
          senderId: sender,
          targetId: target,
          note: 'Rule 16',
          promptAnswerId: null,
          spamScore: null,
          filtered: false,
          weekLimit,
          abroadLimit: null,
          expiryDays: 14,
        });
      // Rule 13: a restriction from Direct Specs refuses before anything is written.
      const restricted = await newMember();
      const target = await newMember();
      await admin.db.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
        VALUES (${restricted}::uuid, 'restricted', '{direct_specs}', 'moderator', 'test')`);
      expect(await raw(restricted, target, 20)).toEqual({ ok: false, refusal: 'restricted' });
      const [written] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM dm_requests WHERE sender_id = ${restricted}::uuid`);
      expect(written!.n).toBe(0);
      await admin.db.execute(
        sql`DELETE FROM account_restrictions WHERE user_id = ${restricted}::uuid`,
      );
      // Rule 16: 20 a week (direct_specs.per_week, passed down by the service).
      const gold = await newMember();
      const targets = await Promise.all(Array.from({ length: 21 }, () => newMember()));
      for (const [i, t] of targets.slice(0, 20).entries()) {
        const sent = await raw(gold, t, 20);
        if (!sent.ok) throw new Error(`request ${i + 1} of 20 refused: ${sent.refusal}`);
      }
      expect(await raw(gold, targets[20]!, 20)).toEqual({
        ok: false,
        refusal: 'week_limit',
        used: 20,
      });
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

    // Rule 18 (P-0782, TRX-557): the spam score's facts are the sender's own Direct Specs, read as
    // the sender; a scored request is stored Filtered with its score, and can still be accepted.
    test('rule 18: the spam signals count my own Direct Specs; a Filtered request keeps its score and can be accepted', async () => {
      const me = await newMember();
      const other = await newMember();
      const targets = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => newMember()));
      await admin.db.execute(
        sql`UPDATE users SET created_at = now() - interval '10 hours' WHERE id = ${me}::uuid`,
      );
      const fresh = await store().spamSignals(me, RECENT_ANSWER_DAYS);
      expect(fresh).toMatchObject({
        sentLastHour: 0,
        sentLastDay: 0,
        answeredRecent: 0,
        declinedRecent: 0,
      });
      expect(fresh.accountAgeHours).toBeGreaterThan(9.9);
      expect(fresh.accountAgeHours).toBeLessThan(10.5);

      const sent = [];
      for (const t of targets) sent.push(await send(me, t));
      // Another sender's request to me is not mine to count.
      await send(other, me);
      const set = (id: string, at: string, status: string) =>
        admin.db.execute(sql`
          UPDATE dm_requests
             SET created_at = now() - ${at}::interval, status = ${status}::dm_status_t,
                 responded_at = CASE WHEN ${status} IN ('accepted', 'declined', 'blocked')
                                     THEN now() ELSE NULL END
           WHERE id = ${id}::uuid`);
      await set(sent[0]!.id, '5 minutes', 'pending');
      await set(sent[1]!.id, '2 hours', 'accepted');
      await set(sent[2]!.id, '3 hours', 'declined');
      await set(sent[3]!.id, '2 days', 'declined');
      await set(sent[4]!.id, '3 days', 'blocked');
      await set(sent[5]!.id, '29 days', 'expired');
      // Older than the 30 days looked at: not counted at all.
      await set(sent[6]!.id, '31 days', 'declined');
      expect(await store().spamSignals(me, RECENT_ANSWER_DAYS)).toMatchObject({
        sentLastHour: 1,
        sentLastDay: 3,
        answeredRecent: 4,
        declinedRecent: 3,
      });
      // P-1002: the look-back is `dm_request.spam_weights.recent_answer_days`, in the SQL itself. A
      // request declined 20 days ago counts over 30 days and not over 14.
      await set(sent[5]!.id, '20 days', 'declined');
      expect(await store().spamSignals(me, 30)).toMatchObject({
        answeredRecent: 5,
        declinedRecent: 4,
      });
      expect(await store().spamSignals(me, 14)).toMatchObject({
        sentLastDay: 3,
        answeredRecent: 4,
        declinedRecent: 3,
      });

      // Scored and Filtered: the recipient's Filtered list, the score stored, still acceptable.
      const target = await newMember();
      const filtered = await send(me, target, true, 0.85);
      expect(filtered.status).toBe('filtered');
      const [row] = await admin.db.execute<{ spam_score: number; status: string }>(sql`
        SELECT round(spam_score::numeric, 3)::float8 AS spam_score, status::text AS status
          FROM dm_requests WHERE id = ${filtered.id}::uuid`);
      expect(row).toEqual({ spam_score: 0.85, status: 'filtered' });
      expect((await store().inbox(target, 'filtered', undefined, 10)).map((r) => r.id)).toEqual([
        filtered.id,
      ]);
      expect(await store().inbox(target, 'pending', undefined, 10)).toEqual([]);
      expect(await store().accept(target, filtered.id, null)).toEqual({
        ok: true,
        conversationId: filtered.conversationId,
      });
      // The seeded threshold (migration 0226).
      expect(await store().config('dm_request.filter_min_score')).toBe(0.7);
    });

    test('P-1032: a Direct Spec to an Incognito member who has not liked the sender answers 404, as to a hidden one; once they like the sender it goes', async () => {
      const published: string[] = [];
      const service = createDirectSpecs({
        store: store(),
        entitlements: {
          resolve: () =>
            Promise.resolve({
              entitlements: {
                'direct_specs.per_week': null,
                'chat.full': true,
                'chat.open_conversations': null,
              },
            }),
        } as unknown as EntitlementResolver,
        abuse: { evaluate: () => Promise.resolve({ matches: [], blocked: false }) },
        signer: nullChatSigner,
        codec: requestsCodec(),
        publish: (userId) => {
          published.push(userId);
          return Promise.resolve();
        },
        logger: createLogger('error'),
      });
      const answer = (sender: string, target: string) =>
        service.send(sender, { target_id: target, note: 'Hello there' }, 'en').then(
          () => 'sent',
          (error: unknown) => (error instanceof ProblemError ? error.code : String(error)),
        );
      const sender = await newMember();
      const incognito = await newMember();
      const hidden = await newMember();
      const restricted = await newMember();
      await admin.db.execute(sql`
        UPDATE profiles SET incognito = (user_id = ${incognito}::uuid),
                            is_hidden = (user_id = ${hidden}::uuid)
         WHERE user_id IN (${incognito}::uuid, ${hidden}::uuid)`);
      await admin.db.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
        VALUES (${restricted}::uuid, 'restricted', '{discovery}', 'moderator', 'test')`);
      expect({
        incognito: await answer(sender, incognito),
        hidden: await answer(sender, hidden),
        restricted: await answer(sender, restricted),
      }).toEqual({ incognito: 'not_found', hidden: 'not_found', restricted: 'not_found' });
      expect(published).toEqual([]);
      // A live Like of the sender's makes the Incognito member reachable (TRX-040).
      await admin.db.execute(sql`
        INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
        VALUES (${incognito}::uuid, ${sender}::uuid, 'like', ${crypto.randomUUID()}::uuid)`);
      expect(await answer(sender, incognito)).toBe('sent');
      expect(published).toEqual([incognito]);
    });
  },
);
