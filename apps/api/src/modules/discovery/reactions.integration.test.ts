import {
  MatchCreatedDataSchema,
  MaybeCreatedDataSchema,
  type ServerFrame,
} from '@1minitman/contracts';
import { createDatabase, enqueueNotification, withMemberTx, type Database } from '@1minitman/db';
import {
  databaseReady,
  setMemberRoleForTest,
  withSharedTablesLock,
} from '@1minitman/db/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import type { PendingReaction } from './application/pending-action-capture';
import { reactionReplayer } from './application/reaction-replayer';
import { createReactions, outboxKeys, type Reactions } from './application/reactions';
import type { ServedSet } from './application/served-set';
import type { PendingActionCapture } from './application/pending-action-capture';
import { pendingReactionCapture, pendingReactionReplay } from './pending-reactions';
import type { RestrictionScope } from './application/shared-ports';
import { memberLocalDay } from './infrastructure/member-local-day';
import { postgresReactionStore } from './infrastructure/postgres-reaction-store';
import { postgresRestrictionCheck } from './infrastructure/postgres-restriction-check';
import { postgresSpecLedger } from './infrastructure/postgres-spec-ledger';
import { redisQuotaCache } from './infrastructure/redis-quota-cache';
import { redisServedSet } from './infrastructure/redis-served-set';

// MOD-07-API-04 (P-0430) on PostgreSQL 16 and the development Redis: the reaction service as the
// member API login (app_api, `app.user_id` set), the real MOD-11 outbox, the Redis served set
// under a random test prefix, a recording publisher and a spy pending-action port. Fixtures and
// reads use the worker login. Every member is synthetic and deleted again with its rows; every
// Redis key written is deleted.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const redisUrl = process.env.REDIS_URL;
const ready = databaseReady(urls) && Boolean(redisUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) throw new Error('Reaction tests need the databases and REDIS_URL in CI');

let member: Database;
let worker: Database;
let redis: RedisClient;
const prefix = `test:p430:${randomUUID()}:`;
const made: string[] = [];
const NOW = new Date();

type Role = 'BASIC' | 'ACTIVE' | 'CLASSIC' | 'SUPER';
const newMember = async (
  role: Role,
  country: string | null = 'NG',
  withProfile = true,
): Promise<string> => {
  const verified = role !== 'BASIC';
  const plan = role === 'SUPER' ? 'gold' : role === 'CLASSIC' ? 'premium' : 'free';
  const rows = await worker.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, first_name, status, role, plan, is_verified, verified_at, country)
    VALUES (${`mod07-api04-${randomUUID()}@example.test`}, 'Synthetic', 'active', ${role}::member_role_t,
            ${plan}::plan_t, ${verified}, ${verified ? sql`now()` : sql`NULL`}, ${country})
    RETURNING id::text AS id`);
  const id = rows[0]!.id;
  made.push(id);
  if (withProfile) {
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, 'Synth', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
  }
  return id;
};

/** A restriction row (GAP-MOD07-21); `when` shifts its window. */
const restrict = async (
  userId: string,
  scope: RestrictionScope[],
  when: 'live' | 'lifted' | 'ended' | 'future' = 'live',
) => {
  const window = {
    live: sql`now() - interval '1 hour', NULL, NULL`,
    lifted: sql`now() - interval '1 hour', NULL, now()`,
    ended: sql`now() - interval '2 hours', now() - interval '1 hour', NULL`,
    future: sql`now() + interval '1 hour', NULL, NULL`,
  }[when];
  await worker.db.execute(sql`
    INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at, ends_at, lifted_at)
    VALUES (${userId}::uuid, 'restricted', ${`{${scope.join(',')}}`}::text[], 'moderator', 'test', ${window})`);
};

let served: ServedSet;
const serve = async (memberId: string, ...targets: string[]) => {
  const day = await withMemberTx(member, memberId, (tx) => memberLocalDay(tx, memberId, NOW));
  await served.add(memberId, targets, day);
};

const frames: { to: string; frame: ServerFrame }[] = [];
const captured: PendingReaction[] = [];
const service = (
  overrides: {
    servedSet?: ServedSet;
    publishFails?: boolean;
    now?: Date;
    pendingCapture?: PendingActionCapture;
  } = {},
): Reactions =>
  createReactions({
    store: postgresReactionStore(member),
    servedSet: overrides.servedSet ?? served,
    restrictionCheckFor: postgresRestrictionCheck,
    pendingCapture: overrides.pendingCapture ?? {
      capture: (_tx, action) => {
        captured.push(action);
        return Promise.resolve();
      },
    },
    outbox: { enqueue: enqueueNotification },
    publish: (to, frame) => {
      if (overrides.publishFails) return Promise.reject(new Error('relay down'));
      frames.push({ to, frame });
      return Promise.resolve();
    },
    logger: createLogger('error'),
    specLedger: postgresSpecLedger(member),
    quotaCache: redisQuotaCache(redis, 500, prefix),
    now: () => overrides.now ?? NOW,
  });

const react = (
  reactions: Reactions,
  actor: string,
  target: string,
  kind: 'like' | 'somewhat' | 'pass',
  clientReactionId = randomUUID(),
) => reactions.react(actor, { targetId: target, kind, clientReactionId, surface: 'for_you' });

const outboxOf = async (userId: string) =>
  (
    await worker.db.execute<{ template_code: string; dedupe_key: string; channel: string }>(sql`
      SELECT template_code, dedupe_key, channel::text AS channel FROM notifications
       WHERE user_id = ${userId}::uuid ORDER BY template_code, channel`)
  ).map((row) => `${row.template_code} ${row.dedupe_key}`);

const n03Params = async (userId: string) => {
  const rows = await worker.db.execute<{ params: Record<string, unknown> }>(sql`
    SELECT params FROM notifications
     WHERE user_id = ${userId}::uuid AND template_code = 'N03' AND channel = 'push'`);
  return rows.map((row) => row.params);
};

const reactionRow = async (actor: string, target: string) => {
  const [row] = await worker.db.execute<{ kind: string; client_reaction_id: string }>(sql`
    SELECT kind::text AS kind, client_reaction_id::text AS client_reaction_id FROM reactions
     WHERE actor_id = ${actor}::uuid AND target_id = ${target}::uuid`);
  return row;
};

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return { code: error.code, ...error.details };
    throw error;
  }
  throw new Error('expected a problem');
};

const framesTo = (to: string) => frames.filter((f) => f.to === to).map((f) => f.frame);

beforeAll(() => {
  if (!ready) return;
  const options = { appEnv: 'staging', max: 2, applicationName: 'api-p430-tests' } as const;
  member = createDatabase({ url: urls.api ?? '', surface: 'member', ...options });
  worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', ...options });
  redis = new RedisClient(redisUrl ?? '');
  served = redisServedSet(redis, 500, prefix);
});

afterAll(async () => {
  if (!ready) return;
  const keys = (await redis.send('KEYS', [`${prefix}*`])) as string[];
  if (keys.length > 0) await redis.del(...keys);
  redis.close();
  if (made.length > 0) {
    const ids = `{${made.join(',')}}`;
    await worker.db.execute(sql`
      DELETE FROM reaction_history WHERE actor_id = ANY(${ids}::uuid[]) OR target_id = ANY(${ids}::uuid[])`);
    await withSharedTablesLock(async () => {
      await worker.db.execute(sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`);
    });
  }
  await Promise.all([member.close(), worker.close()]);
}, 120_000);

describe.skipIf(!ready)('reactions on PostgreSQL and Redis (MOD-07-API-04)', () => {
  test('Like, Somewhat and Pass: the answer, N01 and N02 with their hourly keys, nothing for a Pass', async () => {
    const [a, b, c, d] = await Promise.all([
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await serve(a, b, c, d);
    const reactions = service();

    const liked = await react(reactions, a, b, 'like');
    expect(liked).toEqual({ reaction_id: expect.any(String), replayed: false });
    const somewhat = await react(reactions, a, c, 'somewhat');
    expect(somewhat.match).toBeUndefined();
    const passed = await react(reactions, a, d, 'pass');
    expect(passed.undo_until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(passed.undo_until!).getTime()).toBeGreaterThan(Date.now());

    const n01 = outboxKeys.n01(NOW);
    const n02 = outboxKeys.n02(NOW);
    expect(await outboxOf(b)).toEqual([`N01 ${n01}:in_app`, `N01 ${n01}:push`]);
    expect(await outboxOf(c)).toEqual([`N02 ${n02}:in_app`, `N02 ${n02}:push`]);
    expect(await outboxOf(d)).toEqual([]);
    expect(await outboxOf(a)).toEqual([]);
    expect(n01).toBe(`n01:${NOW.toISOString().slice(0, 13)}`);
    expect(frames.filter((f) => [a, b, c, d].includes(f.to))).toEqual([]);
  });

  test('N01 twice in an hour to the same member: one row per channel', async () => {
    const [target, x, y] = await Promise.all([
      newMember('ACTIVE'),
      newMember('CLASSIC'),
      newMember('ACTIVE'),
    ]);
    await serve(x, target);
    await serve(y, target);
    const reactions = service();
    await react(reactions, x, target, 'like');
    await react(reactions, y, target, 'like');
    const n01 = outboxKeys.n01(NOW);
    expect(await outboxOf(target)).toEqual([`N01 ${n01}:in_app`, `N01 ${n01}:push`]);
  });

  test('a mutual Like is a match: the answer, match.created to both, N03 to both', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('SUPER')]);
    // P-1030 (H5): a legal first name distinct from the nickname; N03 carries the nickname only.
    await worker.db.execute(sql`
      UPDATE users SET first_name = CASE WHEN id = ${a}::uuid THEN 'Ada' ELSE 'Bisi' END
       WHERE id IN (${a}::uuid, ${b}::uuid)`);
    await worker.db.execute(sql`
      UPDATE profiles SET nickname = CASE WHEN user_id = ${a}::uuid THEN 'Starfish' ELSE 'Moonbeam' END
       WHERE user_id IN (${a}::uuid, ${b}::uuid)`);
    await serve(a, b);
    await serve(b, a);
    const reactions = service();
    await react(reactions, a, b, 'like');
    const answer = await react(reactions, b, a, 'like');
    expect(answer.match).toEqual({
      id: expect.any(String),
      kind: 'match',
      intro_session_id: expect.any(String),
    });
    for (const to of [a, b]) {
      const [frame] = framesTo(to);
      expect(frame?.type).toBe('match.created');
      const data = MatchCreatedDataSchema.parse(frame?.data);
      expect(data.match_id).toBe(answer.match!.id);
      expect(data.intro_session_id).toBe(answer.match!.intro_session_id);
      expect(new Date(data.intro_expires_at).getTime()).toBeGreaterThan(Date.now());
    }
    const n03 = outboxKeys.n03(answer.match!.id);
    expect(await outboxOf(a)).toEqual([`N03 ${n03}:in_app`, `N03 ${n03}:push`]);
    // N03's copy arguments: the other member's nickname and the intro window's hours.
    expect(await n03Params(a)).toEqual([
      { name: 'Moonbeam', hours: 24, match_id: answer.match!.id },
    ]);
    expect(await n03Params(b)).toEqual([
      { name: 'Starfish', hours: 24, match_id: answer.match!.id },
    ]);
    expect(JSON.stringify([await n03Params(a), await n03Params(b)])).not.toMatch(/Ada|Bisi/);
    // b had a's N01 before the match.
    expect((await outboxOf(b)).filter((row) => row.startsWith('N03'))).toEqual([
      `N03 ${n03}:in_app`,
      `N03 ${n03}:push`,
    ]);
  });

  // MOD-07 API gate "concurrency tests (mutual reactions)", through the service as the member
  // login (P-0991): the pair lock of `discovery.test.ts` holds under the service's transactions.
  test('API gate (P-0991): mutual Likes sent at once make one match, match.created and N03 once to each', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await serve(b, a);
    const reactions = service();
    const answers = await Promise.all([
      react(reactions, a, b, 'like'),
      react(reactions, b, a, 'like'),
    ]);
    const made = answers.filter((answer) => answer.match !== undefined);
    expect(made.map((answer) => answer.match!.kind)).toEqual(['match']);
    const matchId = made[0]!.match!.id;
    const pairs = await worker.db.execute<{ id: string }>(sql`
      SELECT id FROM matches
       WHERE (user_a, user_b) IN ((${a}::uuid, ${b}::uuid), (${b}::uuid, ${a}::uuid))`);
    expect(pairs.map((row) => row.id)).toEqual([matchId]);
    const n03 = outboxKeys.n03(matchId);
    for (const to of [a, b]) {
      expect(framesTo(to).filter((frame) => frame.type === 'match.created')).toHaveLength(1);
      expect((await outboxOf(to)).filter((row) => row.startsWith('N03'))).toEqual([
        `N03 ${n03}:in_app`,
        `N03 ${n03}:push`,
      ]);
    }
  });

  // A reaction on a pair that already has its match makes nothing new (review of #424): no second
  // N03 and no event, for either member.
  test('a reaction on a pair already matched: no N03 again, no event', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await serve(b, a);
    const reactions = service();
    await react(reactions, a, b, 'like');
    const matched = await react(reactions, b, a, 'like');
    expect(matched.match?.kind).toBe('match');
    const outboxBefore = [await outboxOf(a), await outboxOf(b)];
    const framesBefore = [framesTo(a).length, framesTo(b).length];
    // a likes b again under a new client id: the pair already has its match.
    const again = await react(reactions, a, b, 'like');
    expect(again.match).toBeUndefined();
    expect([await outboxOf(a), await outboxOf(b)]).toEqual(outboxBefore);
    expect([framesTo(a).length, framesTo(b).length]).toEqual(framesBefore);
  });

  test('Somewhat then Like is a maybe (maybe.created, no N03); two Likes upgrade it to a match', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await serve(b, a);
    const reactions = service();
    await react(reactions, a, b, 'somewhat');
    const maybe = await react(reactions, b, a, 'like');
    expect(maybe.match?.kind).toBe('maybe');
    for (const to of [a, b]) {
      expect(framesTo(to).map((f) => f.type)).toEqual(['maybe.created']);
      expect(MaybeCreatedDataSchema.parse(framesTo(to)[0]!.data).match_id).toBe(maybe.match!.id);
    }
    expect(await outboxOf(a)).toEqual([]);
    expect(await outboxOf(b)).toEqual([
      `N02 ${outboxKeys.n02(NOW)}:in_app`,
      `N02 ${outboxKeys.n02(NOW)}:push`,
    ]);

    const upgraded = await react(reactions, a, b, 'like');
    expect(upgraded.match).toEqual({ ...maybe.match!, kind: 'match' });
    for (const to of [a, b]) {
      expect(framesTo(to).map((f) => f.type)).toEqual(['maybe.created', 'match.created']);
    }
    const n03 = outboxKeys.n03(upgraded.match!.id);
    expect(await outboxOf(a)).toEqual([`N03 ${n03}:in_app`, `N03 ${n03}:push`]);
    // The maybe's expiry is kept (rule 7): what is left of the window.
    const [params] = await n03Params(a);
    expect(params?.hours).toBeGreaterThan(0);
    expect(params?.hours).toBeLessThanOrEqual(24);
  });

  test('a replay of the same client id: the first answer, no second outbox row, no event', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await serve(b, a);
    const reactions = service();
    await react(reactions, a, b, 'like');
    const key = randomUUID();
    const first = await react(reactions, b, a, 'like', key);
    const outboxBefore = [await outboxOf(a), await outboxOf(b)];
    const framesBefore = frames.length;
    // The served set has expired meanwhile: a replay is still answered.
    await redis.del(...((await redis.send('KEYS', [`${prefix}*${b}*`])) as string[]));
    const again = await react(reactions, b, a, 'like', key);
    expect(again).toEqual({ ...first, replayed: true });
    expect([await outboxOf(a), await outboxOf(b)]).toEqual(outboxBefore);
    expect(frames.length).toBe(framesBefore);
  });

  test('a replayed Pass answers its Undo deadline again', async () => {
    const [a, b] = await Promise.all([newMember('BASIC'), newMember('ACTIVE')]);
    await serve(a, b);
    const reactions = service();
    const key = randomUUID();
    const first = await react(reactions, a, b, 'pass', key);
    expect(await react(reactions, a, b, 'pass', key)).toEqual({ ...first, replayed: true });
  });

  test('a card not served (today or yesterday) is 404; a served set that cannot answer is 503', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    expect(await problemOf(react(service(), a, b, 'like'))).toEqual({ code: 'not_found' });
    const down: ServedSet = {
      has: () => Promise.reject(new Error('down')),
      which: () => Promise.reject(new Error('down')),
      add: () => Promise.reject(new Error('down')),
    };
    expect(await problemOf(react(service({ servedSet: down }), a, b, 'like'))).toEqual({
      code: 'dependency_unavailable',
    });
    expect(await reactionRow(a, b)).toBeUndefined();

    // Served on the member's previous local day (a deck loaded just before midnight).
    const day = await withMemberTx(member, a, (tx) => memberLocalDay(tx, a, NOW));
    const yesterday = new Date(`${day}T00:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    await served.add(a, [b], yesterday.toISOString().slice(0, 10));
    expect((await react(service(), a, b, 'like')).replayed).toBe(false);
  });

  test('a Like without the Black Badge: 403 entitlement B0, the pending action captured, no reaction', async () => {
    const [a, b] = await Promise.all([newMember('BASIC'), newMember('ACTIVE')]);
    await serve(a, b);
    const key = randomUUID();
    expect(await problemOf(react(service(), a, b, 'somewhat', key))).toEqual({
      code: 'entitlement',
      entitlement: 'react.like_somewhat',
      upsell: 'B0',
    });
    expect(captured.filter((c) => c.memberId === a)).toEqual([
      { memberId: a, kind: 'somewhat', targetId: b, surface: 'for_you', clientReactionId: key },
    ]);
    expect(await reactionRow(a, b)).toBeUndefined();
    expect(await outboxOf(b)).toEqual([]);
    // A Pass is open to everyone.
    expect((await react(service(), a, b, 'pass')).undo_until).toBeDefined();
  });

  test('P-0776 end to end: a refused Like is stored by MOD-06, then replayed once after approval through the live path', async () => {
    const [a, b] = await Promise.all([newMember('BASIC'), newMember('ACTIVE')]);
    await serve(a, b);
    // The very functions main.ts wires (pending-reactions.ts; pending-wiring.test.ts holds main.ts
    // to them): MOD-06's store in the reaction's transaction, the replayer registered.
    const live = service({ pendingCapture: pendingReactionCapture() });
    const replay = pendingReactionReplay(member, live);
    expect(await problemOf(react(live, a, b, 'like'))).toMatchObject({
      code: 'entitlement',
      upsell: 'B0',
    });
    const pendingOf = () =>
      worker.db.execute<{
        id: string;
        kind: string;
        target: string;
        gate: string;
        done: boolean;
      }>(sql`
        SELECT id::text AS id, kind, target_user_id::text AS target, gate, completed_at IS NOT NULL AS done
          FROM pending_actions WHERE user_id = ${a}::uuid`);
    const [stored] = await pendingOf();
    expect(stored).toMatchObject({ kind: 'like', target: b, gate: 'black_badge', done: false });
    expect(await reactionRow(a, b)).toBeUndefined();

    // Not yet verified: nothing is replayed.
    expect(await replay.replay(a)).toEqual({ replayed: 0, failed: 0 });
    expect(await reactionRow(a, b)).toBeUndefined();

    // The Black Badge is approved: the Like is made, keyed on the pending action's id.
    // Roles change only through refresh_member_role(); the test helper sets them as the owner.
    await setMemberRoleForTest(a, { role: 'ACTIVE', verified: true });
    expect(await replay.replay(a)).toEqual({ replayed: 1, failed: 0 });
    expect(await reactionRow(a, b)).toEqual({ kind: 'like', client_reaction_id: stored!.id });
    expect((await pendingOf())[0]?.done).toBe(true);
    expect(await outboxOf(b)).toContain(`N01 ${outboxKeys.n01(NOW)}:push`);

    // Again: nothing left to replay, nothing written twice.
    const outbox = await outboxOf(b);
    expect(await replay.replay(a)).toEqual({ replayed: 0, failed: 0 });
    expect(await outboxOf(b)).toEqual(outbox);
  });

  test('blocked either way answers exactly as an unknown target, 404 (P-1017, MOD-09 rule 12); self is 422 self', async () => {
    const [a, b, c, d] = await Promise.all([
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await worker.db.execute(
      sql`INSERT INTO blocks (blocker_id, blocked_id, surface)
          VALUES (${b}::uuid, ${a}::uuid, 'spec_profile'), (${a}::uuid, ${c}::uuid, 'spec_profile')`,
    );
    const ghost = randomUUID();
    await serve(a, b, a, ghost, c, d);
    const unknown = await problemOf(react(service(), a, ghost, 'pass'));
    expect(unknown).toEqual({ code: 'not_found' });
    // Blocked by the target, and blocking the target: the unknown target's answer, byte for byte.
    expect(await problemOf(react(service(), a, b, 'like'))).toEqual(unknown);
    expect(await problemOf(react(service(), a, c, 'like'))).toEqual(unknown);
    // The positive control: a served, unblocked target is reacted to.
    await react(service(), a, d, 'pass');
    expect(await reactionRow(a, d)).toBeDefined();
    expect(await problemOf(react(service(), a, a, 'like'))).toMatchObject({
      code: 'validation',
      errors: [{ path: 'target_id', code: 'self' }],
    });
    expect(await problemOf(react(service(), a, ghost, 'pass'))).toEqual({ code: 'not_found' });
    expect(await reactionRow(a, b)).toBeUndefined();
  });

  test('a failed publish never fails the reaction', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await serve(b, a);
    await react(service(), a, b, 'like');
    const answer = await react(service({ publishFails: true }), b, a, 'like');
    expect(answer.match?.kind).toBe('match');
  });

  test('Undo inside the window is 200; after it, or twice, 409', async () => {
    const [a, b, c] = await Promise.all([
      newMember('BASIC'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await serve(a, b, c);
    const reactions = service();
    const passed = await react(reactions, a, b, 'pass');
    expect(await reactions.undo(a, b)).toEqual({ reaction_id: passed.reaction_id });
    expect(await problemOf(reactions.undo(a, b))).toEqual({ code: 'nothing_to_undo' });

    await react(reactions, a, c, 'pass');
    await worker.db.execute(sql`
      UPDATE reactions SET undo_until = now() - interval '1 second'
       WHERE actor_id = ${a}::uuid AND target_id = ${c}::uuid`);
    expect(await problemOf(reactions.undo(a, c))).toEqual({ code: 'nothing_to_undo' });
  });

  test('Rewind is Gold: 200 after the window for SUPER; 403 entitlement D15 Gold otherwise', async () => {
    const [gold, free, b] = await Promise.all([
      newMember('SUPER'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await serve(gold, b);
    await serve(free, b);
    const reactions = service();
    const passed = await react(reactions, gold, b, 'pass');
    await react(reactions, free, b, 'pass');
    await worker.db.execute(sql`
      UPDATE reactions SET undo_until = now() - interval '1 second' WHERE target_id = ${b}::uuid`);
    expect(await reactions.rewind(gold, b)).toEqual({ reaction_id: passed.reaction_id });
    expect(await problemOf(reactions.rewind(gold, b))).toEqual({ code: 'nothing_to_undo' });
    expect(await problemOf(reactions.rewind(free, b))).toEqual({
      code: 'entitlement',
      entitlement: 'discovery.rewind',
      upsell: 'D15?plan=gold',
    });
  });
});

describe.skipIf(!ready)('restricted actors and unavailable targets (GAP-MOD07-21, -24)', () => {
  test('a live restriction on discovery or new_conversations is 403 restricted; others allowed', async () => {
    const b = await newMember('ACTIVE');
    const cases: [RestrictionScope[], 'live' | 'lifted' | 'ended' | 'future', boolean][] = [
      [['discovery'], 'live', true],
      [['new_conversations'], 'live', true],
      [['group_posts', 'spotlight'], 'live', false],
      [['discovery', 'new_conversations'], 'lifted', false],
      [['discovery'], 'ended', false],
      [['discovery'], 'future', false],
    ];
    for (const [scope, when, refused] of cases) {
      const a = await newMember('ACTIVE');
      await restrict(a, scope, when);
      await serve(a, b);
      const work = react(service(), a, b, 'like');
      if (refused) {
        expect({ scope, when, problem: await problemOf(work) }).toEqual({
          scope,
          when,
          problem: { code: 'restricted' },
        });
        expect(await reactionRow(a, b)).toBeUndefined();
      } else {
        expect({ scope, when, replayed: (await work).replayed }).toEqual({
          scope,
          when,
          replayed: false,
        });
      }
    }
  });

  test('the adapter reads in its own member transaction when given the database', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await restrict(a, ['discovery']);
    const check = postgresRestrictionCheck(member);
    expect(await check.restrictedFrom(a, 'discovery')).toBe(true);
    expect(await check.restrictedFrom(a, 'spotlight')).toBe(false);
    expect(await check.restrictedFrom(b, 'discovery')).toBe(false);
  });

  test('RestrictionScope is the ck_restr_scope list', async () => {
    const [row] = await worker.db.execute<{ def: string }>(sql`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_restr_scope'`);
    const listed = [...row!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    const scopes: RestrictionScope[] = [
      'new_conversations',
      'direct_specs',
      'group_posts',
      'discovery',
      'spotlight',
    ];
    expect(listed).toEqual(scopes);
  });

  test('a target not active, hidden or with no profile is 404, nothing written', async () => {
    const a = await newMember('ACTIVE');
    const targets: string[] = [];
    for (const status of ['suspended', 'banned', 'deleted', 'deletion_pending', 'onboarding']) {
      const t = await newMember('ACTIVE');
      const scheduled = status === 'deletion_pending' ? sql`now() + interval '14 days'` : sql`NULL`;
      await worker.db.execute(sql`
        UPDATE users SET status = ${status}::account_status_t, deletion_scheduled_for = ${scheduled}
         WHERE id = ${t}::uuid`);
      targets.push(t);
    }
    const hidden = await newMember('ACTIVE');
    await worker.db.execute(
      sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${hidden}::uuid`,
    );
    const noProfile = await newMember('ACTIVE', 'NG', false);
    targets.push(hidden, noProfile);
    await serve(a, ...targets);
    for (const target of targets) {
      expect(await problemOf(react(service(), a, target, 'like'))).toEqual({ code: 'not_found' });
      expect(await reactionRow(a, target)).toBeUndefined();
    }
    expect(await outboxOf(hidden)).toEqual([]);
  });

  test('P-1441 (TRX-1216): a paused target is 404 like a hidden one; a paused actor is 409 profile_paused; nothing written either way; resumed, both go on', async () => {
    const [a, b, c] = await Promise.all([
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await serve(a, b);
    await serve(c, a);
    const setPaused = (id: string, paused: boolean) =>
      worker.db.execute(
        sql`UPDATE profiles SET paused_at = ${paused ? sql`now()` : sql`NULL`} WHERE user_id = ${id}::uuid`,
      );
    await setPaused(b, true);
    expect(await problemOf(react(service(), a, b, 'like'))).toEqual({ code: 'not_found' });
    expect(await reactionRow(a, b)).toBeUndefined();
    expect(await outboxOf(b)).toEqual([]);
    await setPaused(a, true);
    for (const kind of ['like', 'pass'] as const) {
      expect(await problemOf(react(service(), c, a, kind))).toEqual({ code: 'not_found' });
    }
    // The paused member starts nothing either: a like or a pass of theirs is refused.
    const d = await newMember('ACTIVE');
    await serve(a, d);
    for (const kind of ['like', 'pass'] as const) {
      expect(await problemOf(react(service(), a, d, kind))).toEqual({ code: 'profile_paused' });
    }
    expect(await reactionRow(a, d)).toBeUndefined();
    await setPaused(a, false);
    await setPaused(b, false);
    expect((await react(service(), a, b, 'like')).replayed).toBe(false);
  });

  // Served first, hidden after: the served set alone never lets a reaction through (review of #424).
  test('a served target hidden afterwards is 404: no reaction, no notice, no event', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    await worker.db.execute(sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${b}::uuid`);
    const framesBefore = framesTo(b).length;
    expect(await problemOf(react(service(), a, b, 'like'))).toEqual({ code: 'not_found' });
    expect(await reactionRow(a, b)).toBeUndefined();
    expect(await outboxOf(b)).toEqual([]);
    expect(framesTo(b).length).toBe(framesBefore);
  });

  // The hourly N01 key is the first answer's hour: a replay after the hour turns adds no second N01
  // (review of #424).
  test('a replay after the hour boundary still gives one N01', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    const key = randomUUID();
    const first = await react(service(), a, b, 'like', key);
    const later = new Date(NOW.getTime() + 61 * 60_000);
    expect(await react(service({ now: later }), a, b, 'like', key)).toEqual({
      ...first,
      replayed: true,
    });
    const n01 = outboxKeys.n01(NOW);
    expect(await outboxOf(b)).toEqual([`N01 ${n01}:in_app`, `N01 ${n01}:push`]);
  });

  test('an outbox replay still answers after the target became unavailable', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(a, b);
    const key = randomUUID();
    const first = await react(service(), a, b, 'like', key);
    await worker.db.execute(sql`UPDATE users SET status = 'suspended' WHERE id = ${b}::uuid`);
    expect(await react(service(), a, b, 'like', key)).toEqual({ ...first, replayed: true });
  });

  test('the replayer drops a restricted actor and an unavailable target', async () => {
    const [restricted, a, banned, hidden] = await Promise.all([
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('ACTIVE'),
    ]);
    await restrict(restricted, ['new_conversations']);
    await worker.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${banned}::uuid`);
    await worker.db.execute(
      sql`UPDATE profiles SET is_hidden = true WHERE user_id = ${hidden}::uuid`,
    );
    const replayer = reactionReplayer(service());
    for (const [actor, target] of [
      [restricted, a],
      [a, banned],
      [a, hidden],
    ] as const) {
      const id = randomUUID();
      const pending = { id, memberId: actor, kind: 'like', targetUserId: target, targetRef: null };
      expect(await replayer.replay(pending, { idempotencyKey: id })).toBe('dropped');
      expect(await reactionRow(actor, target)).toBeUndefined();
    }
  });
});

describe.skipIf(!ready)('the pending-action replayer (GAP-MOD07-19)', () => {
  const action = (memberId: string, kind: string, targetUserId: string | null) => ({
    id: randomUUID(),
    memberId,
    kind,
    targetUserId,
    targetRef: null,
  });

  test('done after approval, through the live path (outbox and events); idempotent on its key', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    await serve(b, a);
    await react(service(), b, a, 'like');
    const replayer = reactionReplayer(service());
    const pending = action(a, 'like', b);
    // Not served to a by the replay: the replay skips the served check.
    expect(await replayer.replay(pending, { idempotencyKey: pending.id })).toBe('done');
    expect(await reactionRow(a, b)).toEqual({ kind: 'like', client_reaction_id: pending.id });
    expect(framesTo(a).map((f) => f.type)).toEqual(['match.created']);
    const outbox = await outboxOf(b);
    expect(outbox.filter((row) => row.startsWith('N03'))).toHaveLength(2);

    expect(await replayer.replay(pending, { idempotencyKey: pending.id })).toBe('done');
    expect(await outboxOf(b)).toEqual(outbox);
    expect(framesTo(a)).toHaveLength(1);
  });

  test('a Somewhat with no answer sends N02', async () => {
    const [a, b] = await Promise.all([newMember('ACTIVE'), newMember('ACTIVE')]);
    const pending = action(a, 'somewhat', b);
    expect(await reactionReplayer(service()).replay(pending, { idempotencyKey: pending.id })).toBe(
      'done',
    );
    expect(await outboxOf(b)).toEqual([
      `N02 ${outboxKeys.n02(NOW)}:in_app`,
      `N02 ${outboxKeys.n02(NOW)}:push`,
    ]);
  });

  test('dropped: blocked pair, target gone, still not verified, no target, another kind', async () => {
    const [a, b, basic] = await Promise.all([
      newMember('ACTIVE'),
      newMember('ACTIVE'),
      newMember('BASIC'),
    ]);
    await worker.db.execute(
      sql`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${a}::uuid, ${b}::uuid, 'spec_profile')`,
    );
    const replayer = reactionReplayer(service());
    for (const pending of [
      action(a, 'like', b),
      action(a, 'like', randomUUID()),
      action(basic, 'like', b),
      action(a, 'like', null),
      action(a, 'open_profile', b),
    ]) {
      expect(await replayer.replay(pending, { idempotencyKey: pending.id })).toBe('dropped');
    }
    expect(await reactionRow(a, b)).toBeUndefined();
    expect(captured.filter((c) => c.memberId === basic)).toEqual([]);
  });
});

describe.skipIf(!ready)('the member local day', () => {
  test('profiles.timezone, else the country zone, else UTC', async () => {
    const [withProfile, ng, none] = await Promise.all([
      newMember('ACTIVE', 'NG', false),
      newMember('ACTIVE', 'NG'),
      newMember('ACTIVE', null, false),
    ]);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
      VALUES (${withProfile}::uuid, 'Synth', DATE '1995-01-01', 'woman', 'men', 'long_term',
              'Pacific/Kiritimati')`);
    // 23:30 UTC: already the next day in Lagos (UTC+1) and in Kiritimati (UTC+14).
    const late = new Date('2026-12-12T23:30:00Z');
    const day = (id: string) => withMemberTx(member, id, (tx) => memberLocalDay(tx, id, late));
    expect(await day(withProfile)).toBe('2026-12-13');
    expect(await day(ng)).toBe('2026-12-13');
    expect(await day(none)).toBe('2026-12-12');
  });
});
