import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  isClientKind,
  postgresBadgeStore,
  postgresPendingReplay,
  postgresSubmissionStore,
  readerBadgePayment,
  type PendingActionReplayer,
  type PendingActionToReplay,
} from './index';

// MOD-06-API-08 on PostgreSQL (P-0417, TRX-229; plan §4.3 rule 22): a gated action replays once
// after approval, survives a failure between the work and its completion, never runs twice at once,
// and a client kind is handed to the app once. Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

/** A replayer that, like MOD-07's, does its work once per idempotency key. */
const idempotentReplayer = (options: { failFirst?: boolean; delayMs?: number } = {}) => {
  const effects = new Set<string>();
  const calls: PendingActionToReplay[] = [];
  let failNext = options.failFirst === true;
  const replayer: PendingActionReplayer = {
    kinds: ['like', 'somewhat'],
    replay: async (action, { idempotencyKey }) => {
      calls.push(action);
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      effects.add(idempotencyKey);
      if (failNext) {
        // The work committed, then the caller died before completing the action.
        failNext = false;
        throw new Error('crash after the work');
      }
      return 'done';
    },
  };
  return { replayer, effects, calls };
};

describe.skipIf(!memberUrl || !adminUrl)('pending-action replay on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let n = 0;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    const mine = sql`(SELECT id FROM users WHERE email LIKE ${`prep.${run}.%`})`;
    await admin.db.execute(sql`DELETE FROM badge_applications WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM transactions WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`prep.${run}.%`}`);
    await database.close();
    await admin.close();
  });

  const member = async (verified = true) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified,
                         verified_at)
      VALUES (${`prep.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10,
              ${verified}, ${verified ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`);
    return row!.id;
  };
  const action = async (
    userId: string,
    kind: string,
    extra: { gate?: string; expired?: boolean; target?: string } = {},
  ) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO pending_actions (user_id, kind, gate, target_user_id, target_ref, created_at,
                                   expires_at)
      VALUES (${userId}::uuid, ${kind}, ${extra.gate ?? 'black_badge'},
              ${extra.target ?? null}::uuid, ${extra.target ?? null}::uuid,
              ${extra.expired ? sql`now() - interval '31 days'` : sql`now()`},
              ${extra.expired ? sql`now() - interval '1 day'` : sql`now() + interval '30 days'`})
      RETURNING id::text AS id`);
    return row!.id;
  };
  const completed = async (id: string) => {
    const [row] = await admin.db.execute<{ done: boolean }>(sql`
      SELECT completed_at IS NOT NULL AS done FROM pending_actions WHERE id = ${id}::uuid`);
    return row!.done;
  };
  /** An approved application, as MOD-06-API-07's approve leaves it. */
  const approved = async (userId: string) => {
    await admin.db.execute(sql`
      WITH paid AS (
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT ${userId}::uuid, p.product_id, p.id, p.provider, ${`prep-${crypto.randomUUID()}`},
               ${`prep-${crypto.randomUUID()}`}, 'purchase', 'succeeded', p.amount_usd_cents,
               'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider = 'app_store'
         ORDER BY p.version DESC LIMIT 1
        RETURNING id)
      INSERT INTO badge_applications (user_id, status, submitted_at, decided_at,
                                      payment_transaction_id)
      SELECT ${userId}::uuid, 'approved', now(), now(), id FROM paid`);
  };

  test('a verified member: a Like or a Somewhat replays once with its id as the key', async () => {
    const target = await member();
    const { replayer, calls } = idempotentReplayer();
    const replay = postgresPendingReplay(database, [replayer]);
    // One open action per member and gate (uq_pending_action_open).
    for (const kind of ['like', 'somewhat']) {
      const userId = await member();
      const id = await action(userId, kind, { target });
      expect(await replay.replay(userId)).toEqual({ replayed: 1, failed: 0 });
      expect(calls.at(-1)).toEqual({
        id,
        kind,
        memberId: userId,
        targetUserId: target,
        targetRef: target,
      });
      expect(await completed(id)).toBe(true);
      expect(await replay.replay(userId)).toEqual({ replayed: 0, failed: 0 });
    }
    expect(calls).toHaveLength(2);
  });

  test('a failure after the work leaves the action open; the retry completes it, with one effect', async () => {
    const userId = await member();
    const like = await action(userId, 'like', { target: await member() });
    const errors: string[] = [];
    const { replayer, effects, calls } = idempotentReplayer({ failFirst: true });
    const replay = postgresPendingReplay(database, [replayer], (_error, id) => errors.push(id));
    expect(await replay.replay(userId)).toEqual({ replayed: 0, failed: 1 });
    expect(errors).toEqual([like]);
    expect(await completed(like)).toBe(false);
    expect(await replay.replay(userId)).toEqual({ replayed: 1, failed: 0 });
    expect(await completed(like)).toBe(true);
    // Called twice with the same key, so the effect happened once.
    expect(calls.map((c) => c.id)).toEqual([like, like]);
    expect([...effects]).toEqual([like]);
  });

  test('two callers at once (decide and a status read): the action runs once', async () => {
    const userId = await member();
    await action(userId, 'like', { target: await member() });
    const { replayer, calls } = idempotentReplayer({ delayMs: 300 });
    const replay = postgresPendingReplay(database, [replayer]);
    const results = await Promise.all([replay.replay(userId), replay.replay(userId)]);
    expect(results.map((r) => r.replayed).sort()).toEqual([0, 1]);
    expect(calls).toHaveLength(1);
  });

  test('nothing replays before verification, after expiry, for another gate, or without a replayer', async () => {
    const unverified = await member(false);
    const waiting = await action(unverified, 'like', { target: await member() });
    const expiredUser = await member();
    const expired = await action(expiredUser, 'like', { expired: true });
    const otherGate = await member();
    const premium = await action(otherGate, 'like', { gate: 'premium' });
    const clientUser = await member();
    const client = await action(clientUser, 'open_profile', { target: await member() });
    const { replayer, calls } = idempotentReplayer();
    const replay = postgresPendingReplay(database, [replayer]);
    for (const id of [unverified, expiredUser, otherGate, clientUser]) {
      expect(await replay.replay(id)).toEqual({ replayed: 0, failed: 0 });
    }
    expect(calls).toHaveLength(0);
    for (const id of [waiting, expired, premium, client]) expect(await completed(id)).toBe(false);
    // With no replayer registered (MOD-07 not built), a Like waits for one.
    const userId = await member();
    const like = await action(userId, 'like', { target: await member() });
    expect(await postgresPendingReplay(database, []).replay(userId)).toEqual({
      replayed: 0,
      failed: 0,
    });
    expect(await completed(like)).toBe(false);
  });

  test('a dropped action is completed too, so it is never retried', async () => {
    const userId = await member();
    const like = await action(userId, 'like', { target: await member() });
    const replay = postgresPendingReplay(database, [
      { kinds: ['like'], replay: () => Promise.resolve('dropped') },
    ]);
    expect(await replay.replay(userId)).toEqual({ replayed: 1, failed: 0 });
    expect(await completed(like)).toBe(true);
  });

  test('B10 after approval hands a client kind to the app once and completes it', async () => {
    const userId = await member();
    const target = await member();
    await approved(userId);
    const open = await action(userId, 'open_profile', { target });
    const store = postgresSubmissionStore(database, readerBadgePayment());
    const first = await store.status(userId);
    expect(first.status).toBe('approved');
    expect(first.pending_action).toMatchObject({
      kind: 'open_profile',
      gate: 'black_badge',
      target_user_id: target,
      target_ref: target,
    });
    expect(await completed(open)).toBe(true);
    expect((await store.status(userId)).pending_action).toBeNull();
  });

  test('B10 after approval does not hand over an expired client kind', async () => {
    const userId = await member();
    await approved(userId);
    const old = await action(userId, 'open_profile', { expired: true });
    const store = postgresSubmissionStore(database, readerBadgePayment());
    expect((await store.status(userId)).pending_action).toBeNull();
    expect(await completed(old)).toBe(false);
  });

  test('without an error reporter a failure still leaves the action open', async () => {
    const userId = await member();
    const like = await action(userId, 'like', { target: await member() });
    const replay = postgresPendingReplay(database, [
      { kinds: ['like'], replay: () => Promise.reject(new Error('down')) },
    ]);
    expect(await replay.replay(userId)).toEqual({ replayed: 0, failed: 1 });
    expect(await completed(like)).toBe(false);
  });

  test('B10 before approval delivers nothing, and never a server kind', async () => {
    const userId = await member(false);
    await admin.db.execute(sql`
      INSERT INTO badge_applications (user_id, trigger_surface) VALUES (${userId}::uuid, 'like')`);
    const open = await action(userId, 'open_chat', { target: await member() });
    const store = postgresSubmissionStore(database, readerBadgePayment());
    expect((await store.status(userId)).pending_action).toBeNull();
    expect(await completed(open)).toBe(false);
    const approvedId = await member();
    await approved(approvedId);
    const like = await action(approvedId, 'like', { target: await member() });
    expect((await store.status(approvedId)).pending_action).toBeNull();
    expect(await completed(like)).toBe(false);
  });

  test('GET /v1/badge and /v1/badge/status replay first (recovery after a crash)', async () => {
    const userId = await member();
    await approved(userId);
    const { replayer } = idempotentReplayer();
    const replay = postgresPendingReplay(database, [replayer]);
    const viaOverview = await action(userId, 'like', { target: await member() });
    const overview = await postgresBadgeStore(database, replay).overview(userId);
    expect(await completed(viaOverview)).toBe(true);
    expect(overview.pending_action).toBeNull();
    const viaStatus = await action(userId, 'somewhat', { target: await member() });
    await postgresSubmissionStore(database, readerBadgePayment(), replay).status(userId);
    expect(await completed(viaStatus)).toBe(true);
  });

  test('a database failure is reported, never thrown: the read goes on', async () => {
    const unreachable = createDatabase({
      url: memberUrl!.replace(/\/[^/?]+(\?|$)/, `/no_such_db_${run}$1`),
      surface: 'member',
      appEnv: 'local',
    });
    const errors: unknown[] = [];
    const { replayer } = idempotentReplayer();
    const replay = postgresPendingReplay(unreachable, [replayer], (error) => errors.push(error));
    try {
      expect(await replay.replay(crypto.randomUUID())).toEqual({ replayed: 0, failed: 1 });
      expect(errors).toHaveLength(1);
    } finally {
      await unreachable.close();
    }
  });

  test('client kinds are every kind but like and somewhat', () => {
    expect(isClientKind('like')).toBe(false);
    expect(isClientKind('somewhat')).toBe(false);
    for (const kind of ['open_profile', 'open_chat', 'keep_talking', 'direct_spec']) {
      expect(isClientKind(kind)).toBe(true);
    }
  });
});
