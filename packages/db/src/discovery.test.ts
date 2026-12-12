import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  dailySpecCap,
  DiscoveryGuardError,
  recordReaction,
  spendSpecView,
  undoReaction,
  type RecordReactionInput,
} from './discovery';
import {
  feedImpressions,
  hiddenProfiles,
  matches,
  pairCooldowns,
  reactionHistory,
  reactions,
  spotlightRotations,
  usageCounters,
} from './schema/discovery';
import { type MemberRole, users } from './schema/identity';
import { databaseReady, withSharedTablesLock } from './test-env';
import { type Tx, withMemberTx, withWorkerTx } from './transactions';

// MOD-07-DB-01 (MOD-07 plan §8, done-when): behaviour tests for record_reaction(), undo_reaction(),
// spend_spec_view() and daily_spec_cap() through their typed wrappers (src/discovery.ts), on
// PostgreSQL 16. Reactions and spends run as the member API (app_api, member context set), as the
// API will; fixtures and reads use the worker login, which bypasses row-level security. Every
// member is synthetic and made here; the rows are deleted again in afterAll (reaction_history has
// no foreign key, so it is deleted by hand), and config changes are rolled back.
const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

let member: Database;
let worker: Database;
const made: string[] = [];

/** A synthetic member with this role (verified for ACTIVE and above, as the CHECK needs). */
const newMember = async (role: MemberRole): Promise<string> => {
  const verified = ['ACTIVE', 'CLASSIC', 'SUPER'].includes(role);
  const rows = await worker.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`mod07-db01-${randomUUID()}@example.test`}, 'Synthetic', ${role}::member_role_t,
            ${verified}, ${verified ? sql`now()` : sql`NULL`})
    RETURNING id::text AS id`);
  const id = rows[0]!.id;
  made.push(id);
  return id;
};

const react = (
  actorId: string,
  input: Omit<RecordReactionInput, 'actorId' | 'clientReactionId'> & { clientReactionId?: string },
) =>
  withMemberTx(member, actorId, (tx) =>
    recordReaction(tx, { actorId, clientReactionId: randomUUID(), ...input }),
  );

const reactionOf = async (actorId: string, targetId: string) => {
  const [row] = await worker.db
    .select()
    .from(reactions)
    .where(and(eq(reactions.actorId, actorId), eq(reactions.targetId, targetId)));
  return row;
};

const historyOf = async (actorId: string, targetId: string) =>
  (
    await worker.db
      .select({ kind: reactionHistory.kind, event: reactionHistory.event })
      .from(reactionHistory)
      .where(and(eq(reactionHistory.actorId, actorId), eq(reactionHistory.targetId, targetId)))
      .orderBy(reactionHistory.id)
  ).map((row) => `${row.event}:${row.kind}`);

const passCooldownOf = async (userId: string, otherId: string) => {
  const [row] = await worker.db
    .select()
    .from(pairCooldowns)
    .where(
      and(
        eq(pairCooldowns.userId, userId),
        eq(pairCooldowns.otherId, otherId),
        eq(pairCooldowns.reason, 'pass'),
      ),
    );
  return row;
};

const secondsFromNow = (date: Date | null | undefined) =>
  date ? (date.getTime() - Date.now()) / 1000 : Number.NaN;

class Rollback extends Error {}
/** Runs `fn` in a worker transaction that is always rolled back; returns what `fn` returned. */
const rolledBack = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await withWorkerTx(worker, async (tx) => {
    value = await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return value as T;
};

beforeAll(() => {
  if (!ready) return;
  const options = { appEnv: 'staging', max: 1, applicationName: 'db-tests' } as const;
  member = createDatabase({ url: urls.api ?? '', surface: 'member', ...options });
  worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', ...options });
});

afterAll(async () => {
  if (ready && made.length > 0) {
    await worker.db
      .delete(reactionHistory)
      .where(or(inArray(reactionHistory.actorId, made), inArray(reactionHistory.targetId, made)));
    // Deleting users cascades into partitioned tables: wait for partition DDL of other suites.
    await withSharedTablesLock(async () => {
      await worker.db.delete(users).where(inArray(users.id, made));
    });
  }
  if (ready) await Promise.all([member.close(), worker.close()]);
}, 120_000);

describe.skipIf(!ready)('MOD-07 discovery models on PostgreSQL', () => {
  test('the tables without a function writer read through their models', async () => {
    for (const table of [feedImpressions, hiddenProfiles, spotlightRotations, matches]) {
      expect(await worker.db.select().from(table).limit(1)).toBeInstanceOf(Array);
    }
  });

  test('hidden_profiles and spotlight_rotations: insert, read back with defaults', async () => {
    const [a, b] = [await newMember('CLASSIC'), await newMember('SUPER')];
    const read = await rolledBack(async (tx) => {
      await tx.insert(hiddenProfiles).values({ userId: a, hiddenUserId: b });
      const [turn] = await tx
        .insert(spotlightRotations)
        .values({
          userId: b,
          weekStart: '2027-01-04',
          turnNo: 1,
          startsAt: new Date('2027-01-04T18:00:00Z'),
          endsAt: new Date('2027-01-04T18:30:00Z'),
        })
        .returning();
      const [hidden] = await tx.select().from(hiddenProfiles).where(eq(hiddenProfiles.userId, a));
      return { turn, hidden };
    });
    expect(read.hidden?.createdAt).toBeInstanceOf(Date);
    expect(read.turn).toMatchObject({
      status: 'scheduled',
      isPriority: false,
      impressions: 0,
      likesReceived: 0,
      somewhatsReceived: 0,
      position: null,
    });
  });
});

describe.skipIf(!ready)('record_reaction() through recordReaction', () => {
  test('a Like is recorded; the reverse Like makes a match with its intro session', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('ACTIVE')];
    const first = await react(a, { targetId: b, kind: 'like', surface: 'nearby' });
    expect(first).toEqual({
      ok: true,
      outcome: {
        reactionId: expect.any(String),
        replayed: false,
        matchId: null,
        matchKind: null,
        introSessionId: null,
      },
    });
    expect(await reactionOf(a, b)).toMatchObject({
      kind: 'like',
      surface: 'nearby',
      passCount: 0,
      undoUntil: null,
      undoneAt: null,
    });

    const second = await react(b, { targetId: a, kind: 'like' });
    if (!second.ok) throw new Error(second.refusal);
    expect(second.outcome.matchKind).toBe('match');
    expect(second.outcome.introSessionId).toEqual(expect.any(String));
    const [match] = await worker.db
      .select()
      .from(matches)
      .where(eq(matches.id, second.outcome.matchId!));
    expect(match).toMatchObject({
      userA: a < b ? a : b,
      userB: a < b ? b : a,
      kind: 'match',
      status: 'active',
      completedBy: b,
      endedAt: null,
    });
    // intro.window_hours = 24 (OD-02).
    expect(secondsFromNow(match?.introExpiresAt) / 3600).toBeCloseTo(24, 1);
    expect(await historyOf(a, b)).toEqual(['react:like']);
    expect(await historyOf(b, a)).toEqual(['react:like']);
  });

  test('Somewhat + Like is a maybe; a later Like on both sides upgrades the same match', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('SUPER')];
    await react(a, { targetId: b, kind: 'somewhat' });
    const maybe = await react(b, { targetId: a, kind: 'like' });
    if (!maybe.ok) throw new Error(maybe.refusal);
    expect(maybe.outcome.matchKind).toBe('maybe');
    const upgraded = await react(a, { targetId: b, kind: 'like' });
    if (!upgraded.ok) throw new Error(upgraded.refusal);
    expect(upgraded.outcome).toMatchObject({
      matchId: maybe.outcome.matchId,
      matchKind: 'match',
      introSessionId: maybe.outcome.introSessionId,
    });
    const active = await worker.db
      .select({ id: matches.id })
      .from(matches)
      .where(and(inArray(matches.userA, [a, b]), inArray(matches.userB, [a, b])));
    expect(active).toHaveLength(1);
    // The second reaction replaced the first in place: one row, two history rows.
    expect((await reactionOf(a, b))?.kind).toBe('like');
    expect(await historyOf(a, b)).toEqual(['react:somewhat', 'react:like']);
  });

  test('a replay of the same client_reaction_id returns the original outcome and writes nothing', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('ACTIVE')];
    await react(b, { targetId: a, kind: 'like' });
    const clientReactionId = randomUUID();
    const original = await react(a, { targetId: b, kind: 'like', clientReactionId });
    // Even with another kind, the replay is answered from the stored reaction.
    const replay = await react(a, { targetId: b, kind: 'pass', clientReactionId });
    if (!original.ok || !replay.ok) throw new Error('refused');
    expect(replay.outcome).toEqual({ ...original.outcome, replayed: true });
    expect((await reactionOf(a, b))?.kind).toBe('like');
    expect(await historyOf(a, b)).toEqual(['react:like']);
  });

  test('a Pass is open to an unverified member: pass_count, undo window, cooldown, history', async () => {
    const [c, d] = [await newMember('BASIC'), await newMember('ACTIVE')];
    const pass = await react(c, { targetId: d, kind: 'pass' });
    expect(pass).toMatchObject({ ok: true, outcome: { matchId: null, replayed: false } });
    const row = await reactionOf(c, d);
    expect(row).toMatchObject({ kind: 'pass', passCount: 1, undoneAt: null });
    // discovery.pass_undo_seconds = 6; discovery.pass_memory_days = 30.
    expect(secondsFromNow(row?.undoUntil)).toBeGreaterThan(3);
    expect(secondsFromNow(row?.undoUntil)).toBeLessThanOrEqual(6);
    expect(secondsFromNow((await passCooldownOf(c, d))?.until) / 86_400).toBeCloseTo(30, 1);
    // A second Pass on the same person counts up (UF §7.3: hidden for good at 2).
    await react(c, { targetId: d, kind: 'pass' });
    expect((await reactionOf(c, d))?.passCount).toBe(2);
    expect(await historyOf(c, d)).toEqual(['react:pass', 'react:pass']);
  });

  test('a Pass on someone who liked you makes no match', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('ACTIVE')];
    await react(b, { targetId: a, kind: 'like' });
    const pass = await react(a, { targetId: b, kind: 'pass' });
    expect(pass).toMatchObject({ ok: true, outcome: { matchId: null, matchKind: null } });
  });

  test('a Like or Somewhat below ACTIVE is refused (42501, hint black_badge); nothing is written', async () => {
    const [basic, pending, target] = [
      await newMember('BASIC'),
      await newMember('PENDING_REVIEW'),
      await newMember('ACTIVE'),
    ];
    expect(await react(basic, { targetId: target, kind: 'like' })).toEqual({
      ok: false,
      refusal: 'verification_required',
    });
    expect(await react(pending, { targetId: target, kind: 'somewhat' })).toEqual({
      ok: false,
      refusal: 'verification_required',
    });
    expect(await reactionOf(basic, target)).toBeUndefined();
    expect(await historyOf(pending, target)).toEqual([]);
  });

  test('a blocked pair is refused both ways, for a Pass too (42501)', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('ACTIVE')];
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}::uuid, ${a}::uuid, 'spec_profile')`);
    expect(await react(a, { targetId: b, kind: 'like' })).toEqual({
      ok: false,
      refusal: 'blocked_pair',
    });
    expect(await react(b, { targetId: a, kind: 'pass' })).toEqual({
      ok: false,
      refusal: 'blocked_pair',
    });
    expect(await reactionOf(a, b)).toBeUndefined();
  });

  test('self, unknown target and the actor guard', async () => {
    const a = await newMember('ACTIVE');
    expect(await react(a, { targetId: a, kind: 'like' })).toEqual({
      ok: false,
      refusal: 'self_reaction',
    });
    expect(await react(a, { targetId: randomUUID(), kind: 'pass' })).toEqual({
      ok: false,
      refusal: 'unknown_target',
    });
    const other = await newMember('ACTIVE');
    // Acting as another member: the 0007 guard (42501 "actor mismatch").
    const mismatch = await withMemberTx(member, a, (tx) =>
      recordReaction(tx, {
        actorId: other,
        targetId: a,
        kind: 'like',
        clientReactionId: randomUUID(),
      }),
    ).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(DiscoveryGuardError);
    expect(mismatch).toMatchObject({ reason: 'actor_mismatch', cause: expect.anything() });
    // The member API login with no member context (42501 "member context required").
    const noContext = await member.db
      .transaction((tx) => undoReaction(tx, { actorId: a, targetId: other }))
      .catch((error: unknown) => error);
    expect(noContext).toBeInstanceOf(DiscoveryGuardError);
    expect(noContext).toMatchObject({ reason: 'member_context_required' });
  });

  test("a refusal leaves the caller's transaction usable", async () => {
    const basic = await newMember('BASIC');
    const target = await newMember('ACTIVE');
    const after = await withMemberTx(member, basic, async (tx) => {
      const refused = await recordReaction(tx, {
        actorId: basic,
        targetId: target,
        kind: 'like',
        clientReactionId: randomUUID(),
      });
      const rows = await tx.execute<{ one: number }>(sql`SELECT 1 AS one`);
      return { refused, one: rows[0]?.one };
    });
    expect(after).toEqual({ refused: { ok: false, refusal: 'verification_required' }, one: 1 });
  });
});

describe.skipIf(!ready)('undo_reaction() through undoReaction', () => {
  test('inside undo_until the Pass is undone: pass_count down, cooldown gone, history undo', async () => {
    const [c, d] = [await newMember('BASIC'), await newMember('ACTIVE')];
    const pass = await react(c, { targetId: d, kind: 'pass' });
    if (!pass.ok) throw new Error(pass.refusal);
    const undo = await withMemberTx(member, c, (tx) =>
      undoReaction(tx, { actorId: c, targetId: d }),
    );
    expect(undo).toEqual({ ok: true, reactionId: pass.outcome.reactionId });
    expect(await reactionOf(c, d)).toMatchObject({
      kind: 'pass',
      passCount: 0,
      undoneVia: 'undo_toast',
    });
    expect((await reactionOf(c, d))?.undoneAt).toBeInstanceOf(Date);
    expect(await passCooldownOf(c, d)).toBeUndefined();
    expect(await historyOf(c, d)).toEqual(['react:pass', 'undo:pass']);
    // Undone once, there is nothing left to undo.
    expect(
      await withMemberTx(member, c, (tx) => undoReaction(tx, { actorId: c, targetId: d })),
    ).toEqual({ ok: false, refusal: 'nothing_to_undo' });
  });

  test('after undo_until the toast is refused (22023); Rewind still works', async () => {
    const [c, d] = [await newMember('SUPER'), await newMember('ACTIVE')];
    await react(c, { targetId: d, kind: 'pass' });
    // The window has passed: move undo_until into the past rather than wait 6 seconds.
    await worker.db
      .update(reactions)
      .set({ undoUntil: sql`now() - interval '1 second'` })
      .where(and(eq(reactions.actorId, c), eq(reactions.targetId, d)));
    expect(
      await withMemberTx(member, c, (tx) => undoReaction(tx, { actorId: c, targetId: d })),
    ).toEqual({ ok: false, refusal: 'nothing_to_undo' });
    expect((await reactionOf(c, d))?.passCount).toBe(1);
    expect(await passCooldownOf(c, d)).toBeDefined();

    const rewind = await withMemberTx(member, c, (tx) =>
      undoReaction(tx, { actorId: c, targetId: d, via: 'rewind' }),
    );
    expect(rewind.ok).toBe(true);
    expect(await reactionOf(c, d)).toMatchObject({ passCount: 0, undoneVia: 'rewind' });
    expect(await passCooldownOf(c, d)).toBeUndefined();
    expect(await historyOf(c, d)).toEqual(['react:pass', 'rewind:pass']);
  });

  test('a Like cannot be undone', async () => {
    const [a, b] = [await newMember('ACTIVE'), await newMember('ACTIVE')];
    await react(a, { targetId: b, kind: 'like' });
    expect(
      await withMemberTx(member, a, (tx) =>
        undoReaction(tx, { actorId: a, targetId: b, via: 'rewind' }),
      ),
    ).toEqual({ ok: false, refusal: 'nothing_to_undo' });
  });
});

describe.skipIf(!ready)('spend_spec_view() and daily_spec_cap()', () => {
  const spend = (memberId: string, localDay: string) =>
    withMemberTx(member, memberId, (tx) => spendSpecView(tx, { memberId, localDay }));

  const counterOf = async (userId: string, day: string) => {
    const [row] = await worker.db
      .select()
      .from(usageCounters)
      .where(
        and(
          eq(usageCounters.userId, userId),
          eq(usageCounters.metric, 'specs_viewed'),
          eq(usageCounters.periodStart, day),
        ),
      );
    return row;
  };

  test('an unverified member spends up to 25 a local day, then is refused; the counter holds 25', async () => {
    const basic = await newMember('BASIC');
    const day = '2027-01-11';
    for (let used = 1; used <= 25; used += 1) {
      expect(await spend(basic, day)).toEqual({ ok: true, allowed: true, used, limit: 25 });
    }
    expect(await spend(basic, day)).toEqual({ ok: true, allowed: false, used: 25, limit: 25 });
    expect(await spend(basic, day)).toEqual({ ok: true, allowed: false, used: 25, limit: 25 });
    expect(await counterOf(basic, day)).toMatchObject({
      periodKind: 'day',
      count: 25,
      limitSnapshot: 25,
    });
    // The next local day starts again at 1, in a row of its own.
    expect(await spend(basic, '2027-01-12')).toEqual({
      ok: true,
      allowed: true,
      used: 1,
      limit: 25,
    });
    expect((await counterOf(basic, '2027-01-12'))?.count).toBe(1);
  });

  test('verified Free has 50; Premium and Gold have no limit (null snapshot)', async () => {
    const [active, classic, gold] = [
      await newMember('ACTIVE'),
      await newMember('CLASSIC'),
      await newMember('SUPER'),
    ];
    const day = '2027-01-11';
    expect(await spend(active, day)).toEqual({ ok: true, allowed: true, used: 1, limit: 50 });
    expect(await spend(classic, day)).toEqual({ ok: true, allowed: true, used: 1, limit: null });
    expect(await spend(gold, day)).toEqual({ ok: true, allowed: true, used: 1, limit: null });
    expect(await counterOf(classic, day)).toMatchObject({ count: 1, limitSnapshot: null });
  });

  test('an unknown member is refused (22023)', async () => {
    const id = randomUUID();
    expect(await spend(id, '2027-01-11')).toEqual({ ok: false, refusal: 'unknown_member' });
  });

  test('daily_spec_cap() per role matches the seeded config keys and the entitlement matrix', async () => {
    const roles: MemberRole[] = ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'];
    const caps = await withWorkerTx(worker, async (tx) => {
      const out: Record<string, number | null> = {};
      for (const role of roles) out[role] = await dailySpecCap(tx, role);
      return out;
    });
    expect(caps).toEqual({ BASIC: 25, PENDING_REVIEW: 25, ACTIVE: 50, CLASSIC: null, SUPER: null });
    const matrix = await worker.db.execute<{ role: string; value: number | null }>(sql`
      SELECT role::text AS role, value FROM role_entitlements
       WHERE entitlement_key = 'discovery.specs_per_day'`);
    expect(Object.fromEntries(matrix.map((row) => [row.role, row.value]))).toEqual(caps);
  });

  test('daily_spec_cap() reads discovery.daily_cap.*; a key not set falls back to 25 / 50', async () => {
    const read = (tx: Tx) => Promise.all([dailySpecCap(tx, 'BASIC'), dailySpecCap(tx, 'ACTIVE')]);
    const tuned = await rolledBack(async (tx) => {
      await tx.execute(
        sql`UPDATE remote_config SET value = '30'::jsonb WHERE key = 'discovery.daily_cap.basic'`,
      );
      await tx.execute(
        sql`UPDATE remote_config SET value = '120'::jsonb WHERE key = 'discovery.daily_cap.verified_free'`,
      );
      return read(tx);
    });
    expect(tuned).toEqual([30, 120]);
    const unset = await rolledBack(async (tx) => {
      await tx.execute(sql`
        UPDATE remote_config SET value = 'null'::jsonb
         WHERE key IN ('discovery.daily_cap.basic', 'discovery.daily_cap.verified_free')`);
      return read(tx);
    });
    expect(unset).toEqual([25, 50]);
  });
});
