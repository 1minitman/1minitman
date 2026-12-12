import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import {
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
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl)(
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
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`likes.${run}.%`}`),
        adminUrl,
      );
      redis.close();
      await database.close();
      await admin.close();
    });

    const member = async (east = 0) => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified,
                         verified_at, role)
      VALUES (${`likes.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, true, now(),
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

    test('the filter is saved once per member and read back', async () => {
      const me = await member();
      expect(await likes().savedFilter(me)).toBeNull();
      await likes().saveFilter(me, { sort: 'near', kinds: ['like', 'direct'] });
      await likes().saveFilter(me, { sort: 'specs', kinds: ['somewhat'] });
      expect(await likes().savedFilter(me)).toEqual({ sort: 'specs', kinds: ['somewhat'] });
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
      expect(row!.other.distanceKm).toBeGreaterThan(2);
      expect(await reader.match(stranger, m!.id)).toBeNull();
      await reader.markSeen(me, m!.id);
      await reader.markSeen(stranger, m!.id);
      const [seen] = await admin.db.execute<{ a: boolean; b: boolean }>(sql`
      SELECT seen_by_a_at IS NOT NULL AS a, seen_by_b_at IS NOT NULL AS b FROM matches WHERE id = ${m!.id}::uuid`);
      expect(seen).toEqual(me === a ? { a: true, b: false } : { a: false, b: true });
      expect(await reader.config('discovery.distance_bands_km')).toBeDefined();
    });

    test('the tab badge key goes', async () => {
      const id = crypto.randomUUID();
      await redis.send('SET', [unreadBadgeKey(id), '3', 'EX', '60']);
      await redisUnreadBadge(redis).clear(id);
      expect(await redis.exists(unreadBadgeKey(id))).toBe(false);
    });
  },
);
