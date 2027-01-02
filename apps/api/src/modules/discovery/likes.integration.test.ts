import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, decideIntro, unmatch, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { postgresPreferencesStore } from '../member-profile';
import {
  createMatchViews,
  postgresLikesReader,
  postgresMatchReader,
  redisUnreadBadge,
  unreadBadgeKey,
} from './index';

// Likes and the match read on PostgreSQL, the badge on Redis (MOD-07-API-06, P-0432; rules 19–21),
// as the member (RLS applies). Every row and key is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
// Clean-up only: `consent_records` is append-only (as in preferences.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl || !ownerUrl)(
  'likes and the match read (MOD-07-API-06)',
  () => {
    let database: Database;
    let admin: Database;
    const redis = new RedisClient(redisUrl ?? '');
    let n = 0;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    });
    afterAll(async () => {
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records
                   WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`likes.${run}.%`})`;
      });
      await owner.end();
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`likes.${run}.%`}`),
        adminUrl,
      );
      redis.close();
      await database.close();
      await admin.close();
    });

    const member = async (east = 0, status = 'active') => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified,
                         verified_at, role)
      VALUES (${`likes.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t, 10, true, now(),
              'ACTIVE')
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location)
      VALUES (${row!.id}::uuid, ${`Lik${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ST_SetSRID(ST_MakePoint(-140 + ${east}::float / 100, -72), 4326)::geography)`);
      return row!.id;
    };
    const react = async (actor: string, target: string, kind: string, minutesAgo = 0) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, created_at)
      VALUES (${actor}::uuid, ${target}::uuid, ${kind}::reaction_t, ${crypto.randomUUID()}::uuid,
              now() - make_interval(mins => ${minutesAgo}::int))
      RETURNING id::text AS id`);
      return row!.id;
    };
    const likes = () => postgresLikesReader(database);
    const page = {
      sort: 'new' as const,
      kinds: ['like' as const, 'somewhat' as const, 'direct' as const],
      offset: 0,
      limit: 20,
    };

    test('received: newest first, with the reaction; blocked and restricted senders and people I reacted to are out', async () => {
      const me = await member();
      const old = await member(30);
      const recent = await member(10);
      const blocked = await member();
      const restricted = await member();
      const answered = await member();
      await react(old, me, 'like', 30);
      const recentReaction = await react(recent, me, 'somewhat', 5);
      await react(blocked, me, 'like');
      await react(restricted, me, 'like');
      await react(answered, me, 'like');
      await react(me, answered, 'pass');
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}::uuid, ${blocked}::uuid, 'spec_profile')`);
      await admin.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at)
      VALUES (${restricted}::uuid, 'restricted', ARRAY['discovery'], 'moderator', 'spam',
              now() - interval '1 minute')`);
      const got = await likes().received(me, page);
      expect(got.total).toBe(2);
      expect(got.rows.map((r) => [r.userId, r.kind])).toEqual([
        [recent, 'somewhat'],
        [old, 'like'],
      ]);
      expect(got.rows[0]!.reactionId).toBe(recentReaction);
      expect(got.rows[0]!.createdAt).toMatch(/Z$/);
      // Nearest first: `recent` is 0.1° away, `old` 0.3°.
      const near = await likes().received(me, { ...page, sort: 'near' });
      expect(near.rows.map((r) => r.userId)).toEqual([recent, old]);
      expect((await likes().received(me, { ...page, sort: 'specs' })).total).toBe(2);
      // Kinds filter, and a page past the end still counts.
      expect(
        (await likes().received(me, { ...page, kinds: ['like'] })).rows.map((r) => r.userId),
      ).toEqual([old]);
      const past = await likes().received(me, { ...page, offset: 10 });
      expect(past).toEqual({ rows: [], total: 2 });
    });
    test('near and specs order differently from new; an inactive sender is neither listed nor counted; a hidden one still is (rule 22)', async () => {
      const me = await member();
      const far = await member(40);
      const near = await member(5);
      const suspended = await member(0, 'suspended');
      const hidden = await member(20);
      await react(near, me, 'like', 30);
      await react(far, me, 'like', 10);
      await react(hidden, me, 'like', 20);
      await react(suspended, me, 'like', 1);
      await admin.db.execute(sql`
      INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${me}::uuid, ${hidden}::uuid)`);
      // Shared answers: `near` (the oldest like) holds two with me, `hidden` one, `far` (the newest)
      // none, so the specs order differs from the newest-first order.
      const SET = `t_${run.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}_lk`;
      await admin.db.execute(sql`
      INSERT INTO option_sets (key, label_key, needs_consent, multi_select, premium_only, can_be_dealbreaker)
      VALUES (${SET}, 'test.set', NULL, true, false, false)`);
      const opts = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO options (set_key, key, label_key, sort) VALUES (${SET}, 'a', 'test.a', 1), (${SET}, 'b', 'test.b', 2)
      RETURNING id`);
      const [a, b] = opts.map((o) => Number(o.id));
      for (const [user, ids] of [
        [me, [a, b]],
        [near, [a, b]],
        [hidden, [a]],
      ] as const) {
        for (const id of ids) {
          await admin.db.execute(sql`
          INSERT INTO profile_answers (user_id, option_id, set_key) VALUES (${user}::uuid, ${id!}, ${SET})`);
        }
      }
      const order = async (sort: 'new' | 'near' | 'specs') =>
        (await likes().received(me, { ...page, sort })).rows.map((r) => r.userId);
      expect(await order('new')).toEqual([far, hidden, near]);
      expect(await order('near')).toEqual([near, hidden, far]);
      expect(await order('specs')).toEqual([near, hidden, far]);
      expect((await likes().summary(me)).counts.like).toBe(3);
      await admin.db.execute(sql`DELETE FROM profile_answers WHERE set_key = ${SET}`);
      await admin.db.execute(sql`DELETE FROM option_sets WHERE key = ${SET}`);
    });

    test('seen marks only my received reactions, once; the summary counts per kind and what is new', async () => {
      const me = await member();
      const a = await member();
      const b = await member();
      const ra = await react(a, me, 'like');
      await react(b, me, 'somewhat');
      const other = await react(a, b, 'like');
      expect(await likes().summary(me)).toEqual({
        new_likes: 2,
        counts: { like: 1, somewhat: 1, direct: 0 },
      });
      await likes().markSeen(me, [ra, other]);
      const [rows] = await admin.db.execute<{ mine: boolean; theirs: boolean }>(sql`
      SELECT (SELECT seen_by_target_at IS NOT NULL FROM reactions WHERE id = ${ra}::uuid) AS mine,
             (SELECT seen_by_target_at IS NOT NULL FROM reactions WHERE id = ${other}::uuid) AS theirs`);
      expect(rows).toEqual({ mine: true, theirs: false });
      expect((await likes().summary(me)).new_likes).toBe(1);
    });

    test('sent: my live likes and somewhats, newest first; undone and passes are out', async () => {
      const me = await member();
      const liked = await member();
      const undone = await member();
      const passed = await member();
      await react(me, liked, 'like');
      await react(me, undone, 'like');
      await admin.db.execute(sql`
      UPDATE reactions SET undone_at = now(), undone_via = 'rewind'
       WHERE actor_id = ${me}::uuid AND target_id = ${undone}::uuid`);
      await react(me, passed, 'pass');
      const got = await likes().sent(me, { offset: 0, limit: 20 });
      expect(got.rows.map((r) => [r.userId, r.kind, r.reactionId])).toEqual([
        [liked, 'like', null],
      ]);
      expect(got.total).toBe(1);
      expect(await likes().sent(await member(), { offset: 0, limit: 20 })).toEqual({
        rows: [],
        total: 0,
      });
    });

    test('P-1441 (TRX-1216): a paused member is in no likes list, received or sent, nor counted; resumed, they are back', async () => {
      const me = await member();
      const sender = await member();
      const liked = await member();
      await react(sender, me, 'like');
      await react(me, liked, 'like');
      const paused = (id: string, on: boolean) =>
        admin.db.execute(
          sql`UPDATE profiles SET paused_at = ${on ? sql`now()` : sql`NULL`} WHERE user_id = ${id}::uuid`,
        );
      await paused(sender, true);
      await paused(liked, true);
      expect((await likes().received(me, page)).rows).toEqual([]);
      expect((await likes().summary(me)).counts.like).toBe(0);
      expect((await likes().sent(me, { offset: 0, limit: 20 })).total).toBe(0);
      await paused(sender, false);
      await paused(liked, false);
      expect((await likes().received(me, page)).rows.map((r) => r.userId)).toEqual([sender]);
      expect((await likes().sent(me, { offset: 0, limit: 20 })).rows.map((r) => r.userId)).toEqual([
        liked,
      ]);
    });

    test('the filter is saved once per member and read back', async () => {
      const me = await member();
      expect(await likes().savedFilter(me)).toBeNull();
      await likes().saveFilter(me, { sort: 'near', kinds: ['like', 'direct'] });
      await likes().saveFilter(me, { sort: 'specs', kinds: ['somewhat'] });
      expect(await likes().savedFilter(me)).toEqual({ sort: 'specs', kinds: ['somewhat'] });
    });

    test('the match read: a blocked pair, either way, reads as no match, as a stranger does (P-1020)', async () => {
      const reader = postgresMatchReader(database);
      const pairOf = async () => {
        const me = await member();
        const other = await member(10);
        const [a, b] = me < other ? [me, other] : [other, me];
        const [m] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
        RETURNING id::text AS id`);
        return { me, other, id: m!.id };
      };
      for (const blockerIsMe of [true, false]) {
        const { me, other, id } = await pairOf();
        // The positive control: before the block, both read it.
        expect((await reader.match(me, id))?.id).toBe(id);
        const [blocker, blocked] = blockerIsMe ? [me, other] : [other, me];
        await admin.db.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface)
        VALUES (${blocker}::uuid, ${blocked}::uuid, 'chat_actions')`);
        expect([await reader.match(me, id), await reader.match(other, id)]).toEqual([null, null]);
      }
    });

    test('the match read: only for its two people; the other’s card; seen marked on my side only', async () => {
      const me = await member();
      const other = await member(10);
      const stranger = await member();
      const [a, b] = me < other ? [me, other] : [other, me];
      const [m] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`);
      const reader = postgresMatchReader(database);
      expect(await reader.role(me)).toBe('ACTIVE');
      const row = await reader.match(me, m!.id);
      expect(row).toMatchObject({
        id: m!.id,
        kind: 'match',
        status: 'active',
        introSessionId: null,
        other: {
          userId: other,
          isVerified: true,
          mainPhotoMediaId: null,
          invisible: false,
          sharedSpecs: [],
        },
      });
      // 0.1° of longitude at 72° S is about 3.4 km: kilometres, never metres.
      expect(row!.other.distanceKm).toBeGreaterThan(2);
      expect(row!.other.distanceKm).toBeLessThan(5);
      expect(await reader.match(stranger, m!.id)).toBeNull();
      const seenNow = async () => {
        const [seen] = await admin.db.execute<{ a: boolean; b: boolean }>(sql`
          SELECT seen_by_a_at IS NOT NULL AS a, seen_by_b_at IS NOT NULL AS b FROM matches WHERE id = ${m!.id}::uuid`);
        return seen;
      };
      await reader.markSeen(stranger, m!.id);
      expect(await seenNow()).toEqual({ a: false, b: false });
      // Each side marks only its own column: b first (a's stays empty), then a.
      await reader.markSeen(b, m!.id);
      expect(await seenNow()).toEqual({ a: false, b: true });
      await reader.markSeen(a, m!.id);
      expect(await seenNow()).toEqual({ a: true, b: true });
      // And the other order on a second match: a first (b's stays empty), then b.
      const [x, y] = me < stranger ? [me, stranger] : [stranger, me];
      const [m2] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${x}::uuid, ${y}::uuid, 'maybe', now() + interval '1 day')
        RETURNING id::text AS id`);
      const seen2 = async () => {
        const [row] = await admin.db.execute<{ a: boolean; b: boolean }>(sql`
          SELECT seen_by_a_at IS NOT NULL AS a, seen_by_b_at IS NOT NULL AS b FROM matches WHERE id = ${m2!.id}::uuid`);
        return row;
      };
      await reader.markSeen(x, m2!.id);
      expect(await seen2()).toEqual({ a: true, b: false });
      await reader.markSeen(y, m2!.id);
      expect(await seen2()).toEqual({ a: true, b: true });
      expect(await reader.config('discovery.distance_bands_km')).toBeDefined();
    });

    test('a shared consent-gated spec never counts in the specs order; on a full match only under both consents, while my answer predates the match (GAP-MOD04-18)', async () => {
      const me = await member();
      const sharer = await member();
      const newer = await member();
      await react(sharer, me, 'like', 20);
      await react(newer, me, 'like', 10);
      // Consent-gated (faith) and not shown on the profile, like the seeded faith set.
      const FAITH = `t_${run.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}_lkfaith`;
      await admin.db.execute(sql`
        INSERT INTO option_sets (key, label_key, needs_consent, multi_select, premium_only,
                                 can_be_dealbreaker, show_on_profile)
        VALUES (${FAITH}, 'test.faith', 'faith', false, false, false, false)`);
      try {
        const opts = await admin.db.execute<{ id: number; key: string }>(sql`
          INSERT INTO options (set_key, key, label_key, sort)
          VALUES (${FAITH}, 'christian', 'test.christian', 1), (${FAITH}, 'muslim', 'test.muslim', 2)
          RETURNING id, key`);
        const option = Object.fromEntries(opts.map((o) => [o.key, Number(o.id)]));
        // Both answer before the match is made.
        for (const user of [me, sharer]) {
          await admin.db.execute(sql`
            INSERT INTO profile_answers (user_id, option_id, set_key)
            VALUES (${user}::uuid, ${option.christian!}, ${FAITH})`);
        }
        const [a, b] = me < sharer ? [me, sharer] : [sharer, me];
        const [m] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
          VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
          RETURNING id::text AS id`);
        // Each record a second after the one before, so the latest never ties.
        let tick = 0;
        const consent = (id: string, action: 'granted' | 'withdrawn') => {
          tick += 1;
          return admin.db.execute(sql`
            INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
            VALUES (${id}::uuid, 'faith', ${action}::consent_action_t, 'v1', 'P2',
                    now() + make_interval(secs => ${tick}::int))`);
        };
        /** My faith answer saved through the member profile's store (PUT /v1/me/answers). */
        const save = (key: 'christian' | 'muslim') =>
          postgresPreferencesStore(database).inTransaction(me, (store) =>
            store.replaceAnswers([{ setKey: FAITH, optionIds: [option[key]!] }]),
          );
        const seen = async () => ({
          specs: (await likes().received(me, { ...page, sort: 'specs' })).rows.map((r) => r.userId),
          match: (await postgresMatchReader(database).match(me, m!.id))!.other.sharedSpecs,
        });
        await consent(me, 'granted');
        const oneSide = await seen();
        await consent(sharer, 'granted');
        const both = await seen();
        // The same live match as a maybe: plain keys only (a gated key needs a full match).
        const kindOf = (kind: 'match' | 'maybe') =>
          admin.db.execute(
            sql`UPDATE matches SET kind = ${kind}::match_kind_t WHERE id = ${m!.id}::uuid`,
          );
        await kindOf('maybe');
        const onMaybe = await seen();
        await kindOf('match');
        await consent(me, 'withdrawn');
        const withdrawn = await seen();
        await consent(me, 'granted');
        // Re-saving the same answer after the match changes nothing.
        await save('christian');
        const resaved = await seen();
        // A real change after the match hides it for this match, even once changed back.
        await save('muslim');
        await save('christian');
        const changedBack = await seen();
        // The specs order never counts the gated key: the newest like stays first throughout.
        const order = [newer, sharer];
        expect({ oneSide, both, onMaybe, withdrawn, resaved, changedBack }).toEqual({
          oneSide: { specs: order, match: [] },
          both: { specs: order, match: [`${FAITH}:christian`] },
          onMaybe: { specs: order, match: [] },
          withdrawn: { specs: order, match: [] },
          resaved: { specs: order, match: [`${FAITH}:christian`] },
          changedBack: { specs: order, match: [] },
        });
      } finally {
        await admin.db.execute(sql`DELETE FROM profile_answers WHERE set_key = ${FAITH}`);
        await admin.db.execute(sql`DELETE FROM option_sets WHERE key = ${FAITH}`);
      }
    });

    /** A match between two members, made `minutesAgo`, with an intro session in `status` or none. */
    const matchOf = async (
      one: string,
      two: string,
      options: {
        minutesAgo?: number;
        intro?: string | null;
        expiresIn?: string;
        decideBy?: string;
      } = {},
    ) => {
      const [a, b] = one < two ? [one, two] : [two, one];
      const [m] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at, created_at)
        VALUES (${a}::uuid, ${b}::uuid, 'match', now() + ${options.expiresIn ?? '1 day'}::interval,
                now() - make_interval(mins => ${options.minutesAgo ?? 0}::int))
        RETURNING id::text AS id`);
      const intro = options.intro === undefined ? 'waiting' : options.intro;
      if (intro) {
        await admin.db.execute(sql`
          INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, decide_by)
          VALUES (${m!.id}::uuid, ${a}::uuid, ${b}::uuid, ${intro}::intro_status_t,
                  now() + interval '1 day', ${options.decideBy ?? null}::timestamptz)`);
      }
      return m!.id;
    };

    test('MOD-08-API-02: fresh matches are mine with an intro still to come, newest first, paged by cursor', async () => {
      const me = await member();
      const [w, l, e, d, x, none, hidden, gone] = await Promise.all(
        [1, 2, 3, 4, 5, 6, 7, 8].map((i) => member(i)),
      );
      const waiting = await matchOf(me, w!, { minutesAgo: 3, intro: 'waiting' });
      const live = await matchOf(me, l!, { minutesAgo: 2, intro: 'live' });
      const ended = await matchOf(me, e!, {
        minutesAgo: 1,
        intro: 'ended',
        decideBy: '2026-12-31T10:00:00Z',
      });
      await matchOf(me, d!, { minutesAgo: 4, intro: 'decided' });
      await matchOf(me, x!, { minutesAgo: 5, intro: 'waiting', expiresIn: '-1 hour' });
      await matchOf(me, none!, { minutesAgo: 6, intro: null });
      await matchOf(me, hidden!, { minutesAgo: 7, intro: 'waiting' });
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended' WHERE user_id = ${hidden!}::uuid`,
      );
      await matchOf(gone!, w!, { minutesAgo: 1, intro: 'waiting' });
      const reader = postgresMatchReader(database);
      const all = await reader.fresh(me, null, 10);
      expect(all.map((row) => row.id)).toEqual([ended, live, waiting]);
      expect(all[0]).toMatchObject({
        introStatus: 'ended',
        decideBy: '2026-12-31T10:00:00.000Z',
        other: { userId: e },
      });
      expect(all[1]).toMatchObject({ introStatus: 'live', decideBy: null });
      const first = await reader.fresh(me, null, 1);
      expect(first.map((row) => row.id)).toEqual([ended]);
      const rest = await reader.fresh(me, { createdAt: first[0]!.createdAt, id: first[0]!.id }, 10);
      expect(rest.map((row) => row.id)).toEqual([live, waiting]);
    });

    test('MOD-08-API-02: two matches made in one millisecond are both paged, in id order', async () => {
      const me = await member();
      const [p, q] = [await member(1), await member(2)];
      const one = await matchOf(me, p!);
      const two = await matchOf(me, q!);
      // The same millisecond, different microseconds: the cursor carries milliseconds only.
      await admin.db.execute(sql`
        UPDATE matches SET created_at = CASE WHEN id = ${one}::uuid
                                             THEN TIMESTAMPTZ '2026-12-12 09:00:00.000400+00'
                                             ELSE TIMESTAMPTZ '2026-12-12 09:00:00.000100+00' END
         WHERE id IN (${one}::uuid, ${two}::uuid)`);
      const reader = postgresMatchReader(database);
      const [higher, lower] = one > two ? [one, two] : [two, one];
      const first = await reader.fresh(me, null, 1);
      expect(first.map((row) => row.id)).toEqual([higher]);
      const next = await reader.fresh(me, { createdAt: first[0]!.createdAt, id: first[0]!.id }, 5);
      expect(next.map((row) => row.id)).toEqual([lower]);
    });

    test('MOD-08-API-02: the single read carries the intro status and deadline', async () => {
      const me = await member();
      const other = await member(10);
      const id = await matchOf(me, other, { intro: 'ended', decideBy: '2026-12-31T10:00:00Z' });
      const reader = postgresMatchReader(database);
      expect(await reader.match(me, id)).toMatchObject({
        introStatus: 'ended',
        decideBy: '2026-12-31T10:00:00.000Z',
      });
    });

    test('P-1030 (H2, H3): after an unmatch, a move-on, or a block then an unblock, GET /v1/matches/{id} is a 404 for both; a live match still reads', async () => {
      const reader = postgresMatchReader(database);
      const views = createMatchViews({
        reader,
        signer: { sign: () => Promise.resolve(null) },
        consent: {
          sensitiveSets: () => Promise.resolve(new Map()),
          hasConsent: () => Promise.resolve(false),
        },
        presence: { present: () => Promise.resolve(new Set<string>()) },
        badge: { clear: () => Promise.resolve() },
        entitlements: { resolve: () => Promise.resolve(null) },
      });
      const statusOf = async (id: string) => {
        const [row] = await admin.db.execute<{ status: string }>(sql`
          SELECT status::text AS status FROM matches WHERE id = ${id}::uuid`);
        return row!.status;
      };
      const pair = async () => {
        const me = await member();
        const other = await member(10);
        const id = await matchOf(me, other, { intro: 'ended' });
        // The positive control: while live, both read it.
        expect((await views.view(me, id)).id).toBe(id);
        expect((await reader.match(other, id))?.id).toBe(id);
        return { me, other, id };
      };
      const gone = async ({ me, other, id }: { me: string; other: string; id: string }) => {
        expect([await reader.match(me, id), await reader.match(other, id)]).toEqual([null, null]);
        for (const who of [me, other]) {
          await expect(views.view(who, id)).rejects.toMatchObject({ code: 'not_found' });
        }
      };

      const unmatched = await pair();
      expect(
        await withMemberTx(database, unmatched.me, (tx) =>
          unmatch(tx, { matchId: unmatched.id, userId: unmatched.me }),
        ),
      ).toEqual({ ok: true });
      expect(await statusOf(unmatched.id)).toBe('unmatched');
      await gone(unmatched);

      const movedOn = await pair();
      const [session] = await admin.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM intro_sessions WHERE match_id = ${movedOn.id}::uuid`);
      expect(
        await withMemberTx(database, movedOn.me, (tx) =>
          decideIntro(tx, { sessionId: session!.id, userId: movedOn.me, decision: 'move_on' }),
        ),
      ).toEqual({ ok: true, outcome: 'moved_on' });
      expect(await statusOf(movedOn.id)).toBe('moved_on');
      await gone(movedOn);

      // A block past its undo window, then an unblock from the list: the block is finalized
      // first (the match becomes `blocked`), and the unblock does not bring it back (H3).
      const blocked = await pair();
      const [block] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface, created_at, undo_until)
        VALUES (${blocked.me}::uuid, ${blocked.other}::uuid, 'chat_actions',
                now() - interval '1 minute', now() - interval '50 seconds')
        RETURNING id::text AS id`);
      await withMemberTx(database, blocked.me, (tx) =>
        tx.execute(sql`SELECT * FROM unblock_member(${blocked.me}::uuid, ${block!.id}::uuid, 48)`),
      );
      const [unblocked] = await admin.db.execute<{ done: boolean }>(sql`
        SELECT unblocked_at IS NOT NULL AS done FROM blocks WHERE id = ${block!.id}::uuid`);
      expect(unblocked!.done).toBe(true);
      expect(await statusOf(blocked.id)).toBe('blocked');
      await gone(blocked);

      // Each pair's own live match is untouched by the others: a fresh one reads.
      const live = await pair();
      expect((await views.view(live.other, live.id)).status).toBe('active');
    });

    test('the tab badge key goes', async () => {
      const id = crypto.randomUUID();
      await redis.send('SET', [unreadBadgeKey(id), '3', 'EX', '60']);
      await redisUnreadBadge(redis).clear(id);
      expect(await redis.exists(unreadBadgeKey(id))).toBe(false);
    });
  },
);
