import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { createRedisSessionDenyList } from '../../platform/auth';
import type { AccessTokenVerifier } from '../../platform/auth/member';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { connectionKey, userChannel } from '../../platform/realtime/channels';
import { createRedisConnectionRegistry } from '../../platform/realtime/connection-registry';
import { createWebSocketGateway } from '../../platform/realtime/gateway';
import { createRedisRelay } from '../../platform/realtime/relay';
import {
  createGroupSystemMessages,
  createGroupsMessages,
  groupMessagesCodec,
  postgresGroupsMessagesStore,
} from './index';

// MOD-12-API-07 (P-0576), the plan's acceptance: "Two-instance test delivers to both sockets;
// blocked pair excluded". Two API instances in this process, each with its own Redis connections
// and gateway, against the local Redis and a migrated database. A post, a delete and a system card
// go out through instance one's gateway: members on both instances get group.message.new and
// group.message.deleted; a member in a blocked pair with the sender gets neither, but does get the
// card (a card has no sender). A marker sent after each step proves a frame that never came.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);
const logger = createLogger('error');
const REDIS_CEILING_MS = 2_000;
const FRAME_CEILING_MS = 10_000;

/** Tokens are `tok:<member>:<session>`. */
const tokens: AccessTokenVerifier = {
  verify: (token) => {
    const [kind, memberId, sessionId] = token.split(':');
    if (kind !== 'tok' || !memberId || !sessionId) return Promise.resolve(null);
    return Promise.resolve({
      memberId,
      sessionId,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      clientKind: 'app' as const,
    });
  },
};

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

describe.skipIf(!memberUrl || !ownerUrl || !redisUrl)(
  'group frames across two API instances',
  () => {
    let database: Database;
    let owner: postgres.Sql;
    let admin: RedisClient;
    const users: string[] = [];
    const instances: { stop: () => Promise<void> }[] = [];
    const sockets: WebSocket[] = [];
    let n = 0;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      admin = new RedisClient(redisUrl!);
    });
    afterAll(async () => {
      for (const socket of sockets) socket.close(1000);
      await Promise.all(instances.map((instance) => instance.stop()));
      if (users.length > 0) {
        await admin.send('DEL', users.map(connectionKey));
        const groups = owner`SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM group_message_client_ids WHERE sender_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM group_messages WHERE group_id IN (${groups})`;
        await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
        await owner`DELETE FROM group_members WHERE group_id IN (${groups})`;
        await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
      }
      admin.close();
      await owner.end();
      await database.close();
    });

    const startInstance = () => {
      const publisher = new RedisClient(redisUrl!);
      const subscriber = new RedisClient(redisUrl!);
      const relay = createRedisRelay({
        subscriber,
        publisher,
        logger,
        timeoutMs: REDIS_CEILING_MS,
      });
      const gateway = createWebSocketGateway({
        tokens,
        denyList: createRedisSessionDenyList(publisher, REDIS_CEILING_MS),
        relay,
        registry: createRedisConnectionRegistry(publisher, REDIS_CEILING_MS),
        logger,
      });
      const app = createRouter();
      app.get('/v1/ws', (c) => gateway.upgrade(c));
      const server = Bun.serve({
        port: 0,
        fetch: (request, bunServer) => app.fetch(request, bunServer),
        websocket: gateway.websocket,
      });
      const instance = {
        gateway,
        ws: `ws://localhost:${server.port}/v1/ws`,
        async stop() {
          await gateway.close();
          await server.stop(true);
          subscriber.close();
          publisher.close();
        },
      };
      instances.push(instance);
      return instance;
    };

    /** A member app's socket: authenticates and records every frame. */
    const connect = async (url: string, memberId: string) => {
      const socket = new WebSocket(url);
      sockets.push(socket);
      const frames: Frame[] = [];
      socket.addEventListener('message', (event) =>
        frames.push(JSON.parse(String(event.data)) as Frame),
      );
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve());
        socket.addEventListener('error', () => reject(new Error('websocket error')));
      });
      const waitFor = async (match: (frame: Frame) => boolean) => {
        const deadline = Date.now() + FRAME_CEILING_MS;
        while (Date.now() < deadline) {
          const hit = frames.find(match);
          if (hit) return hit;
          await Bun.sleep(10);
        }
        throw new Error('frame did not arrive');
      };
      socket.send(JSON.stringify({ type: 'auth', id: 'a', data: { token: `tok:${memberId}:s` } }));
      await waitFor((frame) => frame.type === 'ready');
      return { frames, waitFor };
    };
    /** Waits until Redis reports a subscriber on the member's channel. */
    const subscribed = async (memberId: string) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const reply = (await admin.send('PUBSUB', ['NUMSUB', userChannel(memberId)])) as [
          string,
          number,
        ];
        if (Number(reply[1]) >= 1) return;
        await Bun.sleep(20);
      }
      throw new Error(`no subscriber for ${memberId}`);
    };

    const person = async () => {
      n += 1;
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gfan.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
      users.push(row!.id);
      await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${letters(`Fan${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
      await setMemberRoleForTest(row!.id, { role: 'ACTIVE', grant: { source: 'badge' } }, ownerUrl);
      return row!.id;
    };

    test('a post, a delete and a card reach members on both instances; a blocked pair is excluded', async () => {
      const [host, sender, onOne, onTwo, blocked] = [
        await person(),
        await person(),
        await person(),
        await person(),
        await person(),
      ];
      const [g] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at)
      VALUES (${host}, ${letters(`Fanout ${run}`)}, 'active', 'public', now())
      RETURNING id::text AS id`;
      const groupId = g!.id;
      await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      SELECT ${groupId}, u, CASE WHEN u = ${host}::uuid THEN 'owner' ELSE 'member' END::group_role_t,
             'active', now() - interval '1 hour'
        FROM unnest(${[host, sender, onOne, onTwo, blocked]}::uuid[]) AS u`;
      await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocked}, ${sender}, 'group')`;
      const [meetupRow] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
      SELECT 'group', 'Book swap', ${sender}, v.id, ${groupId}, now() + interval '1 day',
             now() + interval '1 day 2 hours', 'scheduled'
        FROM venues v ORDER BY v.id LIMIT 1
      RETURNING id::text AS id`;

      const [one, two] = [startInstance(), startInstance()];
      const a = await connect(one.ws, onOne);
      const b = await connect(two.ws, onTwo);
      const c = await connect(two.ws, blocked);
      for (const id of [onOne, onTwo, blocked]) await subscribed(id);
      const store = postgresGroupsMessagesStore(database);
      const publish = (userId: string, frame: { type: string; data: Record<string, unknown> }) =>
        one.gateway.publishToUser(userId, frame as never);
      const messages = createGroupsMessages({
        store,
        flags: { isOn: () => Promise.resolve(true) },
        entitlements: {
          resolve: () => Promise.resolve({ entitlements: { 'groups.post': true } }),
        } as never,
        abuse: { evaluate: () => Promise.resolve({ blocked: false, matches: [] }) } as never,
        limit: () => Promise.resolve({ outcome: 'allowed' }),
        publish,
        codec: groupMessagesCodec(),
        logger,
      });
      const cards = createGroupSystemMessages({
        store,
        publish,
        logger,
        flags: { isOn: () => Promise.resolve(true) },
      });
      let markers = 0;
      /** A marker to the blocked member after a step: once it is in, any frame before it would be. */
      const settle = async () => {
        markers += 1;
        const n = markers;
        await one.gateway.publishToUser(blocked, { type: 'test.marker', data: { n } } as never);
        await c.waitFor((frame) => frame.type === 'test.marker' && frame.data.n === n);
      };
      const kinds = (frames: Frame[]) =>
        frames
          .filter((frame) => frame.type.startsWith('group.'))
          .map((frame) =>
            frame.type === 'group.message.new'
              ? `new:${(frame.data.message as { kind: string }).kind}`
              : frame.type,
          );

      const sent = await messages.send(
        sender,
        groupId,
        { client_msg_id: crypto.randomUUID(), body: 'hello both' },
        'en',
      );
      await a.waitFor((frame) => frame.type === 'group.message.new');
      await b.waitFor((frame) => frame.type === 'group.message.new');
      await settle();
      await messages.remove(host, groupId, sent.message.id);
      await a.waitFor((frame) => frame.type === 'group.message.deleted');
      await b.waitFor((frame) => frame.type === 'group.message.deleted');
      await settle();
      const card = await cards.postGroupSystemMessage(groupId, {
        meetupId: meetupRow!.id,
        pinned: true,
        actorId: sender,
      });
      for (const socket of [a, b, c]) {
        await socket.waitFor(
          (frame) =>
            frame.type === 'group.message.new' &&
            (frame.data.message as { id: string }).id === card.message.id,
        );
      }
      expect({
        one: kinds(a.frames),
        two: kinds(b.frames),
        blocked: kinds(c.frames),
        cardBody: (b.frames.at(-1)!.data.message as { body: unknown }).body,
      }).toEqual({
        one: ['new:text', 'group.message.deleted', 'new:system'],
        two: ['new:text', 'group.message.deleted', 'new:system'],
        blocked: ['new:system'],
        cardBody: null,
      });
    }, 60_000);
  },
);
