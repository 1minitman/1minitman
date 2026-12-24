import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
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
import { reactionReplayer } from './application/reaction-replayer';
import { createReactions, type Reactions } from './application/reactions';
import { createServedRecorder } from './application/served-recorder';
import type { ServedSet } from './application/served-set';
import { createSpecQuota, type QuotaCache } from './application/spec-quota';
import { memberLocalDay } from './infrastructure/member-local-day';
import { postgresReactionStore } from './infrastructure/postgres-reaction-store';
import { postgresRestrictionCheck } from './infrastructure/postgres-restriction-check';
import { postgresSpecLedger } from './infrastructure/postgres-spec-ledger';
import { quotaKey, redisQuotaCache } from './infrastructure/redis-quota-cache';
import { redisServedSet } from './infrastructure/redis-served-set';

// MOD-07-API-03 (P-0429, TRX-237) on PostgreSQL 16 and the development Redis: the daily spec-view
// quota as spent by the reaction service (member API login, `app.user_id` set) and read by
// `remaining()`. Fixtures and reads use the worker login. Every member is synthetic and deleted
// again with its rows (usage_counters cascade); every Redis key written is deleted.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const redisUrl = process.env.REDIS_URL;
const ready = databaseReady(urls) && Boolean(redisUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) throw new Error('Spec quota tests need the databases and REDIS_URL in CI');

let member: Database;
let worker: Database;
let redis: RedisClient;
const prefix = `test:p429:${randomUUID()}:`;
const made: string[] = [];
const NOW = new Date();
const TOMORROW = new Date(NOW.getTime() + 86_400_000);

type Role = 'BASIC' | 'PENDING_REVIEW' | 'ACTIVE' | 'CLASSIC' | 'SUPER';
const newMember = async (role: Role): Promise<string> => {
  const verified = role !== 'BASIC' && role !== 'PENDING_REVIEW';
  const plan = role === 'SUPER' ? 'gold' : role === 'CLASSIC' ? 'premium' : 'free';
  const rows = await worker.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, first_name, status, role, plan, is_verified, verified_at, country)
    VALUES (${`mod07-api03-${randomUUID()}@example.test`}, 'Synthetic', 'active', ${role}::member_role_t,
            ${plan}::plan_t, ${verified}, ${verified ? sql`now()` : sql`NULL`}, 'NG')
    RETURNING id::text AS id`);
  const id = rows[0]!.id;
  made.push(id);
  await worker.db.execute(sql`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${id}::uuid, 'Synth', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
  return id;
};

/** 51 targets, shared by every actor (a cap is per actor). */
let targets: string[] = [];

let served: ServedSet;
let cache: QuotaCache;
const dayOf = (memberId: string, at: Date = NOW) =>
  withMemberTx(member, memberId, (tx) => memberLocalDay(tx, memberId, at));
const serve = async (memberId: string, ids: string[], at: Date = NOW) =>
  served.add(memberId, ids, await dayOf(memberId, at));

const service = (now: Date = NOW, quotaCache: QuotaCache = cache): Reactions =>
  createReactions({
    store: postgresReactionStore(member),
    servedSet: served,
    restrictionCheckFor: postgresRestrictionCheck,
    pendingCapture: { capture: () => Promise.resolve() },
    outbox: { enqueue: () => Promise.resolve() },
    publish: () => Promise.resolve(),
    logger: createLogger('error'),
    specLedger: postgresSpecLedger(member),
    quotaCache,
    now: () => now,
  });

const quota = (quotaCache: QuotaCache = cache) =>
  createSpecQuota({
    ledger: postgresSpecLedger(member),
    cache: quotaCache,
    logger: createLogger('error'),
  });

const react = (
  reactions: Reactions,
  actor: string,
  target: string,
  kind: 'like' | 'somewhat' | 'pass',
  clientReactionId = randomUUID(),
) => reactions.react(actor, { targetId: target, kind, clientReactionId, surface: 'for_you' });

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return { code: error.code, ...error.details };
    throw error;
  }
  throw new Error('expected a problem');
};

/** `usage_counters.count` for `specs_viewed` on the day, read as the worker. */
const counted = async (userId: string, day: string) => {
  const [row] = await worker.db.execute<{ count: number }>(sql`
    SELECT count FROM usage_counters
     WHERE user_id = ${userId}::uuid AND metric = 'specs_viewed' AND period_start = ${day}::date`);
  return row ? Number(row.count) : 0;
};

/** Sets the day's count directly (a member who already spent `n`). */
const setCount = async (userId: string, day: string, n: number) => {
  await worker.db.execute(sql`
    INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
    VALUES (${userId}::uuid, 'specs_viewed', ${day}::date, 'day', ${n})
    ON CONFLICT (user_id, metric, period_start) DO UPDATE SET count = EXCLUDED.count`);
};

const reactionCount = async (actor: string) => {
  const [row] = await worker.db.execute<{ n: number; h: number }>(sql`
    SELECT (SELECT count(*) FROM reactions WHERE actor_id = ${actor}::uuid)::int AS n,
           (SELECT count(*) FROM reaction_history WHERE actor_id = ${actor}::uuid)::int AS h`);
  return { reactions: Number(row!.n), history: Number(row!.h) };
};

const cached = async (memberId: string, day: string) =>
  (await redis.send('HMGET', [prefix + quotaKey(memberId, day), 'used', 'limit'])) as unknown[];

beforeAll(async () => {
  if (!ready) return;
  const options = { appEnv: 'staging', max: 4, applicationName: 'api-p429-tests' } as const;
  member = createDatabase({ url: urls.api ?? '', surface: 'member', ...options });
  worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', ...options });
  redis = new RedisClient(redisUrl ?? '');
  served = redisServedSet(redis, 500, prefix);
  cache = redisQuotaCache(redis, 500, prefix);
  targets = await Promise.all(Array.from({ length: 51 }, () => newMember('ACTIVE')));
}, 120_000);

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

describe.skipIf(!ready)('the daily spec-view quota (MOD-07-API-03)', () => {
  // P-0775 (GAP-MOD07-20, TRX-550): what D7 and D4 show is recorded through the same recorder the
  // likes list and the spec profile use, into the real served set; showing spends nothing, and
  // the reaction from there pays the day's quota exactly as one from the deck.
  const recorder = () => createServedRecorder({ served, localDay: (memberId) => dayOf(memberId) });

  test('P-0775: a card shown on D7 or D4 can be liked back; one not shown is still 404', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await recorder().record(active, [targets[0]!]);
    expect(await counted(active, day)).toBe(0);
    const reactions = service();
    expect((await react(reactions, active, targets[0]!, 'like')).reaction_id).toBeString();
    expect(await counted(active, day)).toBe(1);
    expect(await problemOf(react(reactions, active, targets[1]!, 'like'))).toEqual({
      code: 'not_found',
    });
  });

  test('P-0775: liking back from D7 or D4 at the cap is 402 quota_exhausted, as from the deck, and writes nothing', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await setCount(active, day, 50);
    await recorder().record(active, [targets[2]!]);
    const before = await reactionCount(active);
    expect(await problemOf(react(service(), active, targets[2]!, 'like'))).toMatchObject({
      code: 'quota_exhausted',
      limit: 50,
      used: 50,
    });
    expect(await reactionCount(active)).toEqual(before);
    expect(await counted(active, day)).toBe(50);
  });

  test('BASIC: 25 first reactions, the 26th is 402 with the Black Badge upsell and writes nothing', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    await serve(basic, targets);
    const reactions = service();
    for (const target of targets.slice(0, 25)) await react(reactions, basic, target, 'pass');
    expect(await counted(basic, day)).toBe(25);
    expect(await cached(basic, day)).toEqual(['25', '25']);
    const before = await reactionCount(basic);

    expect(await problemOf(react(reactions, basic, targets[25]!, 'pass'))).toEqual({
      code: 'quota_exhausted',
      upsell: 'B0',
      limit: 25,
      used: 25,
    });
    expect(await reactionCount(basic)).toEqual(before);
    expect(before).toEqual({ reactions: 25, history: 25 });
    expect(await counted(basic, day)).toBe(25);
    expect(await quota().remaining(basic, day)).toEqual({ used: 25, limit: 25, remaining: 0 });
  }, 60_000);

  test('PENDING_REVIEW is capped at 25 with the Black Badge upsell too', async () => {
    const pending = await newMember('PENDING_REVIEW');
    const day = await dayOf(pending);
    await setCount(pending, day, 25);
    await serve(pending, [targets[0]!]);
    expect(await problemOf(react(service(), pending, targets[0]!, 'pass'))).toMatchObject({
      code: 'quota_exhausted',
      upsell: 'B0',
      limit: 25,
    });
  });

  test('ACTIVE: 50 first reactions, then 402 with the Premium upsell', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await serve(active, targets);
    const reactions = service();
    for (const [i, target] of targets.slice(0, 50).entries()) {
      await react(reactions, active, target, i % 2 === 0 ? 'like' : 'pass');
    }
    expect(await counted(active, day)).toBe(50);
    expect(await problemOf(react(reactions, active, targets[50]!, 'like'))).toEqual({
      code: 'quota_exhausted',
      upsell: 'D15?plan=premium',
      limit: 50,
      used: 50,
    });
    expect((await reactionCount(active)).reactions).toBe(50);
  }, 60_000);

  test('CLASSIC and SUPER: no limit, never refused, still counted', async () => {
    for (const role of ['CLASSIC', 'SUPER'] as const) {
      const paid = await newMember(role);
      const day = await dayOf(paid);
      await setCount(paid, day, 60);
      await serve(paid, targets.slice(0, 2));
      await react(service(), paid, targets[0]!, 'like');
      await react(service(), paid, targets[1]!, 'pass');
      expect(await counted(paid, day)).toBe(62);
      expect(await cached(paid, day)).toEqual(['62', 'none']);
      expect(await quota().remaining(paid, day)).toEqual({
        used: 62,
        limit: null,
        remaining: null,
      });
    }
  });

  test('one spend per target per day: Pass, Undo, then Like spends once; Undo refunds nothing', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    const [t] = targets;
    await serve(active, [t!]);
    const reactions = service();
    await react(reactions, active, t!, 'pass');
    expect(await counted(active, day)).toBe(1);
    await reactions.undo(active, t!);
    expect(await counted(active, day)).toBe(1);
    expect(await quota().remaining(active, day)).toMatchObject({ used: 1, remaining: 49 });
    await react(reactions, active, t!, 'like');
    await react(reactions, active, t!, 'somewhat');
    expect(await counted(active, day)).toBe(1);
  });

  test('Rewind refunds nothing either', async () => {
    const gold = await newMember('SUPER');
    const day = await dayOf(gold);
    await serve(gold, [targets[0]!]);
    const reactions = service();
    await react(reactions, gold, targets[0]!, 'pass');
    await reactions.rewind(gold, targets[0]!);
    expect(await counted(gold, day)).toBe(1);
  });

  test('a replay of a known client id spends nothing, even at the cap', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    await serve(basic, [targets[0]!]);
    const reactions = service();
    const clientId = randomUUID();
    const first = await react(reactions, basic, targets[0]!, 'pass', clientId);
    expect(await counted(basic, day)).toBe(1);
    expect((await react(reactions, basic, targets[0]!, 'pass', clientId)).replayed).toBe(true);
    expect(await counted(basic, day)).toBe(1);
    await setCount(basic, day, 25);
    const again = await react(reactions, basic, targets[0]!, 'pass', clientId);
    expect(again).toMatchObject({ reaction_id: first.reaction_id, replayed: true });
    expect(await counted(basic, day)).toBe(25);
  });

  test('a refused Like (no Black Badge) spends nothing', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    await serve(basic, [targets[0]!]);
    expect(await problemOf(react(service(), basic, targets[0]!, 'like'))).toMatchObject({
      code: 'entitlement',
    });
    expect(await counted(basic, day)).toBe(0);
  });

  test('an unverified Like at the cap is answered 403 entitlement first (its pending action is kept)', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    await serve(basic, [targets[0]!]);
    await setCount(basic, day, 25);
    expect(await problemOf(react(service(), basic, targets[0]!, 'somewhat'))).toMatchObject({
      code: 'entitlement',
      upsell: 'B0',
    });
    expect(await counted(basic, day)).toBe(25);
    expect(await reactionCount(basic)).toEqual({ reactions: 0, history: 0 });
  });

  test('a new local day starts from zero, and yesterday’s reaction does not cover today', async () => {
    const basic = await newMember('BASIC');
    const today = await dayOf(basic);
    const tomorrow = await dayOf(basic, TOMORROW);
    expect(tomorrow).not.toBe(today);
    await serve(basic, targets.slice(0, 2));
    await setCount(basic, today, 24);
    await react(service(), basic, targets[0]!, 'pass');
    expect(await counted(basic, today)).toBe(25);

    // The next day: a fresh count, and the same target spends again (first reaction that day).
    await serve(basic, targets.slice(0, 2), TOMORROW);
    const later = service(TOMORROW);
    await react(later, basic, targets[1]!, 'pass');
    await react(later, basic, targets[0]!, 'pass');
    expect(await counted(basic, tomorrow)).toBe(2);
    expect(await counted(basic, today)).toBe(25);
    expect(await quota().remaining(basic, tomorrow)).toEqual({ used: 2, limit: 25, remaining: 23 });
  });

  test('two first reactions at once with one view left: one is 402, the count stays at the cap', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    await serve(basic, targets.slice(0, 2));
    await setCount(basic, day, 24);
    const results = await Promise.allSettled([
      react(service(), basic, targets[0]!, 'pass'),
      react(service(), basic, targets[1]!, 'pass'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [refused] = results.filter((r) => r.status === 'rejected');
    expect((refused!.reason as ProblemError).code).toBe('quota_exhausted');
    expect(await counted(basic, day)).toBe(25);
  });

  test('two reactions to the same target at once spend once', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await serve(active, [targets[0]!]);
    await Promise.all([
      react(service(), active, targets[0]!, 'pass'),
      react(service(), active, targets[0]!, 'like'),
    ]);
    expect(await counted(active, day)).toBe(1);
  });

  test('a cache that cannot be written never fails the reaction', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await serve(active, [targets[0]!]);
    const broken: QuotaCache = {
      get: () => Promise.reject(new Error('down')),
      put: () => Promise.reject(new Error('down')),
    };
    await react(service(NOW, broken), active, targets[0]!, 'pass');
    expect(await counted(active, day)).toBe(1);
  });
});

describe.skipIf(!ready)('remaining() on Redis and PostgreSQL (MOD-07-API-03)', () => {
  test('from Redis; after a flush it re-seeds from usage_counters; with Redis down, the database', async () => {
    const active = await newMember('ACTIVE');
    const day = await dayOf(active);
    await serve(active, targets.slice(0, 3));
    const reactions = service();
    for (const target of targets.slice(0, 3)) await react(reactions, active, target, 'pass');
    expect(await cached(active, day)).toEqual(['3', '50']);
    expect(await quota().remaining(active, day)).toEqual({ used: 3, limit: 50, remaining: 47 });

    // Redis wins while it has the key (it mirrors the authority).
    await redis.send('HSET', [prefix + quotaKey(active, day), 'used', '4']);
    expect(await quota().remaining(active, day)).toMatchObject({ used: 4 });

    // A flush loses nothing: the durable count answers and the key is written again.
    await redis.del(prefix + quotaKey(active, day));
    expect(await quota().remaining(active, day)).toEqual({ used: 3, limit: 50, remaining: 47 });
    expect(await cached(active, day)).toEqual(['3', '50']);
    await react(reactions, active, targets[3]!, 'pass').catch(() => undefined);
    // targets[3] was not served: nothing spent, the count is unchanged.
    expect(await quota().remaining(active, day)).toMatchObject({ used: 3 });

    const down: QuotaCache = {
      get: () => Promise.reject(new Error('down')),
      put: () => Promise.reject(new Error('not called')),
    };
    expect(await quota(down).remaining(active, day)).toEqual({ used: 3, limit: 50, remaining: 47 });
  });

  test('a member with nothing spent; a cached cap after the Black Badge is re-read (25 of 50)', async () => {
    const basic = await newMember('BASIC');
    const day = await dayOf(basic);
    expect(await quota().remaining(basic, day)).toEqual({ used: 0, limit: 25, remaining: 25 });
    await setCount(basic, day, 25);
    await cache.put(basic, day, { used: 25, limit: 25 });
    // The Black Badge through the owner helper: users.role moves only by refresh_member_role().
    await setMemberRoleForTest(basic, { role: 'ACTIVE', grant: { source: 'badge' } });
    expect(await quota().remaining(basic, day)).toEqual({ used: 25, limit: 50, remaining: 25 });
    expect(await cached(basic, day)).toEqual(['25', '50']);
  });
});

describe.skipIf(!ready)('the pending-action replayer and the quota (MOD-07-API-03)', () => {
  const action = (memberId: string, targetUserId: string) => ({
    id: randomUUID(),
    memberId,
    kind: 'like',
    targetUserId,
    targetRef: null,
  });

  test('a replayed Like spends when allowed; at the cap it is still recorded, unspent', async () => {
    const approved = await newMember('ACTIVE');
    const day = await dayOf(approved);
    const replayer = reactionReplayer(service());
    const first = action(approved, targets[0]!);
    expect(await replayer.replay(first, { idempotencyKey: first.id })).toBe('done');
    expect(await counted(approved, day)).toBe(1);
    // Its own retry spends nothing.
    expect(await replayer.replay(first, { idempotencyKey: first.id })).toBe('done');
    expect(await counted(approved, day)).toBe(1);

    await setCount(approved, day, 50);
    const atCap = action(approved, targets[1]!);
    expect(await replayer.replay(atCap, { idempotencyKey: atCap.id })).toBe('done');
    expect(await counted(approved, day)).toBe(50);
    const [row] = await worker.db.execute<{ kind: string }>(sql`
      SELECT kind::text AS kind FROM reactions
       WHERE actor_id = ${approved}::uuid AND target_id = ${targets[1]!}::uuid`);
    expect(row).toEqual({ kind: 'like' });
  });
});
