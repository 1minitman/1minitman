import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { postgresLocaleOf, TYPING_TTL_SECONDS, typingKey, typingStore } from './index';

// The typing line on PostgreSQL and Redis (MOD-08-API-10, P-0454; TRX-265): who may be told (as
// the member: a participant, an open conversation, not read-only or hidden, no block), the
// 6-second key, and the member's stored locale. Every row and key is this run's own.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl)(
  'typing on PostgreSQL and Redis (MOD-08-API-10)',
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
      const mine = sql`(SELECT id FROM users WHERE email LIKE ${`typ.${run}.%`})`;
      await admin.db.execute(
        sql`DELETE FROM conversations WHERE user_a IN ${mine} OR user_b IN ${mine}`,
      );
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`typ.${run}.%`}`),
        adminUrl,
      );
      redis.close();
      await database.close();
      await admin.close();
    });

    const member = async (locale = 'en') => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, locale)
      VALUES (${`typ.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, ${locale}::app_locale)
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
    const store = () => typingStore(database, redis);

    test('the peer: the other member of an open conversation; nobody for a request, a stranger, read-only, hidden or a block', async () => {
      const me = await member();
      const ada = await member();
      const conv = await conversation(me, ada);
      expect(await store().typingPeer(me, conv)).toBe(ada);
      expect(await store().typingPeer(await member(), conv)).toBeNull();
      const request = await conversation(me, await member(), 'request');
      expect(await store().typingPeer(me, request)).toBeNull();
      const ro = await conversation(me, await member());
      await admin.db.execute(sql`
      UPDATE conversation_participants SET read_only_reason = 'plan_lapsed'
       WHERE conversation_id = ${ro}::uuid AND user_id = ${me}::uuid`);
      expect(await store().typingPeer(me, ro)).toBeNull();
      const hidden = await conversation(me, await member());
      await admin.db.execute(sql`
      UPDATE conversation_participants SET hidden_at = now()
       WHERE conversation_id = ${hidden}::uuid AND user_id = ${me}::uuid`);
      expect(await store().typingPeer(me, hidden)).toBeNull();
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${ada}::uuid, ${me}::uuid, 'chat_actions')`);
      expect(await store().typingPeer(me, conv)).toBeNull();
    });

    test('the key: set once with its 6 s life, refreshed without a second start, removed by stop', async () => {
      const conv = crypto.randomUUID();
      const me = crypto.randomUUID();
      const key = typingKey(conv, me);
      expect(key).toBe(`typing:${conv}:${me}`);
      expect(await store().start(conv, me)).toBe(true);
      const ttl = Number(await redis.send('TTL', [key]));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(TYPING_TTL_SECONDS);
      expect(await store().start(conv, me)).toBe(false);
      expect(Number(await redis.send('TTL', [key]))).toBeGreaterThan(0);
      expect(await store().stop(conv, me)).toBe(true);
      expect(await store().stop(conv, me)).toBe(false);
      expect(Number(await redis.send('EXISTS', [key]))).toBe(0);
    });

    test('the locale is the member’s stored one', async () => {
      expect(await postgresLocaleOf(database)(await member('fr'))).toBe('fr');
      expect(await postgresLocaleOf(database)(crypto.randomUUID())).toBe('en');
    });
  },
);
