import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, type Database, type Tx } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  accountRestrictedFrame,
  accountSignalFromEnv,
  createWorkerAccountSignal,
  ENTITLEMENTS_CHANGED_FRAME,
} from '../realtime/account-signal';
import {
  createRestrictionsExpire,
  EXPIRE_AUDIT,
  expireOne,
  expireRestrictions,
  noExpiryBilling,
  restrictionsExpire,
  restrictionsExpireBilling,
} from './restrictions-expire';

// `restrictions.expire` (MOD-05-WRK-01, P-0403, TRX-217). Every row is this run's own and every
// call names its rows (`onlyIds`), so other suites' sanctions are untouched.

describe('the worker account signal', () => {
  test('clears the cached entitlements, then sends both frames on the member channel', async () => {
    const calls: string[] = [];
    let closed = 0;
    const signal = createWorkerAccountSignal({
      del: (key) => {
        calls.push(`del ${key}`);
        return Promise.resolve(1);
      },
      publish: (channel, message) => {
        calls.push(`publish ${channel} ${message}`);
        return Promise.resolve(1);
      },
      close: () => {
        closed += 1;
      },
    });
    await signal.changed('m1', 'active');
    signal.close();
    expect(calls).toEqual([
      'del ent:m1',
      `publish ch:user:m1 ${accountRestrictedFrame('active')}`,
      `publish ch:user:m1 ${ENTITLEMENTS_CHANGED_FRAME}`,
    ]);
    expect(closed).toBe(1);
  });

  test('a Redis that does not answer is a rejection; no REDIS_URL is no signal', async () => {
    const slow = createWorkerAccountSignal(
      { del: () => new Promise(() => {}), publish: () => Promise.resolve(1), close: () => {} },
      10,
    );
    await expect(slow.changed('m1', 'active')).rejects.toThrow('timed out');
    expect(accountSignalFromEnv({})).toBeNull();
    const fake = {
      del: () => Promise.resolve(1),
      publish: () => Promise.resolve(1),
      close: () => {},
    };
    expect(accountSignalFromEnv({ REDIS_URL: 'redis://x' }, () => fake)).not.toBeNull();
  });
});

describe('the job', () => {
  test('is restrictions.expire, closes its signal, and logs the outcome', async () => {
    expect(restrictionsExpire.name).toBe('restrictions.expire');
    let closed = 0;
    const logger = recordingLogger();
    const job = createRestrictionsExpire({
      accountSignal: () => ({
        changed: () => Promise.resolve(),
        close: () => {
          closed += 1;
        },
      }),
      billing: noExpiryBilling,
    });
    const controller = new AbortController();
    controller.abort();
    await job.handle({}, { database: {} as Database, logger, signal: controller.signal } as never);
    expect(closed).toBe(1);
    expect(logger.lines.find((line) => line.message === 'restrictions expired')?.fields).toEqual({
      expired: 0,
      rounds: 0,
    });
    expect(await noExpiryBilling.lostPaidDays({} as Tx, 'm', new Date())).toBe(0);
    expect(await noExpiryBilling.resumeWebSubscription('m')).toBeUndefined();
  });
});

describe.skipIf(!databaseTestsReady)('restrictions.expire on PostgreSQL', () => {
  let worker: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const members: string[] = [];
  let n = 0;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 4 });
  });
  afterAll(async () => {
    // `moderation_actions` is append-only (its trigger refuses even ON DELETE SET NULL), so the
    // members it points at stay, synthetic and unread; the rest go.
    await worker.sql`DELETE FROM notifications WHERE user_id = ANY(${members}::uuid[])`;
    await worker.sql`DELETE FROM billing_credits WHERE user_id = ANY(${members}::uuid[])`;
    // P-1284's web plans, grants and hand-offs: the owner's to delete (the worker may not).
    if (migrationUrl) {
      const owner = postgres(migrationUrl, { max: 1, onnotice: () => {} });
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${members}::text[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${members}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${members}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${members}::uuid[])`;
      await owner.end();
    }
    await worker.sql`
      DELETE FROM users u WHERE u.id = ANY(${members}::uuid[])
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`;
    await worker.close();
  });

  const member = async (status = 'active', hidden: string | null = null) => {
    n += 1;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status)
      VALUES (${`exp.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status})
      RETURNING id`;
    await worker.sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            is_hidden, hidden_reason)
      VALUES (${row!.id}, ${`Exp${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${hidden !== null}, ${hidden})`;
    members.push(row!.id);
    return row!.id;
  };
  /** A sanction that started two days ago and ends `endsIn` hours from now (negative: ended). */
  const sanction = async (userId: string, kind: string, endsIn: number | null) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at)
      VALUES (${userId}, ${kind}, 'moderator',
              ${kind === 'banned' ? 'ban_evasion' : 'harassment'}, now() - interval '2 days',
              ${endsIn === null ? null : worker.sql`now() + make_interval(hours => ${endsIn})`})
      RETURNING id`;
    return row!.id;
  };
  const rowOf = async (id: string) => {
    const [row] = await worker.sql<{ lifted: boolean; credited: number }[]>`
      SELECT lifted_at IS NOT NULL AS lifted, paid_days_credited AS credited
        FROM account_restrictions WHERE id = ${id}`;
    return row!;
  };
  const accountOf = async (userId: string) => {
    const [row] = await worker.sql<{ status: string; hidden_reason: string | null }[]>`
      SELECT u.status::text AS status, p.hidden_reason
        FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = ${userId}`;
    return row!;
  };

  test('P-1284 (GAP-MOD05-10, rule 12): with the job’s MOD-10 port an ended suspension resumes the web plan and credits the paid days lost', async () => {
    const suspended = await member('suspended', 'suspended');
    const ended = await sanction(suspended, 'suspended', -1);
    const [price] = await worker.sql<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    const [sub] = await worker.sql<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${suspended}, 'premium', ${price!.id}, 'flutterwave', ${`p1284.${crypto.randomUUID()}`},
              'paused', now() - interval '5 days', now() + interval '25 days')
      RETURNING id::text AS id`;
    // A paid grant over the whole suspension (it started two days ago): two days and the seconds
    // since, rounded up (paidDaysBetween), so three.
    await worker.sql`
      SELECT grant_entitlement(${suspended}::uuid, 'subscription'::grant_source_t, ${sub!.id}::uuid,
                               'premium'::plan_t, now() - interval '5 days',
                               now() + interval '25 days', 'test'::text)`;
    await expireRestrictions(worker, {
      onlyIds: [ended],
      billing: restrictionsExpireBilling(worker),
    });
    expect((await rowOf(ended)).credited).toBe(3);
    const handOffs = await worker.sql<{ event: string; source: string; by: string }[]>`
      SELECT event_id AS event, payload ->> 'source' AS source,
             payload -> 'data' ->> 'requested_by' AS by
        FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ${suspended}`;
    expect(handOffs).toHaveLength(1);
    expect(handOffs[0]).toMatchObject({ source: 'resume', by: 'restrictions.expire' });
    expect(handOffs[0]!.event.startsWith(`resume:${sub!.id}:`)).toBe(true);
  });

  test('an ended suspension: lifted, the account shown, credited, N35, audit and ledger; bans and future ends stay', async () => {
    const suspended = await member('suspended', 'suspended');
    const ended = await sanction(suspended, 'suspended', -1);
    const banned = await member('banned', 'banned');
    const ban = await sanction(banned, 'banned', null);
    const later = await member('restricted');
    const future = await sanction(later, 'restricted', 5);
    const signals: string[] = [];
    const resumed: string[] = [];
    const outcome = await expireRestrictions(worker, {
      onlyIds: [ended, ban, future],
      billing: {
        lostPaidDays: () => Promise.resolve(2),
        resumeWebSubscription: (id) => {
          resumed.push(id);
          return Promise.resolve();
        },
      },
      accountSignal: {
        changed: (id, status) => {
          signals.push(`${id}:${status}`);
          return Promise.resolve();
        },
        close: () => {},
      },
    });
    expect(outcome.expired.map((e) => e.id)).toEqual([ended]);
    expect(await rowOf(ended)).toEqual({ lifted: true, credited: 2 });
    expect(await accountOf(suspended)).toEqual({ status: 'active', hidden_reason: null });
    expect((await rowOf(ban)).lifted).toBe(false);
    expect((await rowOf(future)).lifted).toBe(false);
    expect(await accountOf(banned)).toEqual({ status: 'banned', hidden_reason: 'banned' });
    const [credit] = await worker.sql<{ days: number; reason: string }[]>`
      SELECT days, reason FROM billing_credits WHERE restriction_id = ${ended}`;
    expect(credit).toEqual({ days: 2, reason: 'restriction_cleared' });
    const notices = await worker.sql<{ template_code: string }[]>`
      SELECT DISTINCT template_code FROM notifications WHERE user_id = ${suspended}`;
    expect(notices.map((row) => row.template_code)).toEqual(['N35']);
    const audit = await worker.sql<{ action: string; actor_kind: string }[]>`
      SELECT action, actor_kind::text AS actor_kind FROM admin_audit_log
       WHERE target_id = ${suspended} ORDER BY id`;
    expect([...audit]).toEqual([{ action: EXPIRE_AUDIT.suspended, actor_kind: 'system' }]);
    const [ledger] = await worker.sql<{ action: string; actor_kind: string }[]>`
      SELECT action::text AS action, actor_kind::text AS actor_kind FROM moderation_actions
       WHERE target_user_id = ${suspended}`;
    expect(ledger).toEqual({ action: 'unsuspend', actor_kind: 'system' });
    expect(resumed).toEqual([suspended]);
    expect(signals).toEqual([`${suspended}:active`]);
    // A second run changes nothing.
    expect((await expireRestrictions(worker, { onlyIds: [ended] })).expired).toEqual([]);
  });

  test('an ended suspension under a live restriction leaves the member restricted, the suspension hide gone', async () => {
    const userId = await member('suspended', 'suspended');
    await sanction(userId, 'restricted', 24);
    const ended = await sanction(userId, 'suspended', -1);
    await expireRestrictions(worker, { onlyIds: [ended] });
    expect(await accountOf(userId)).toEqual({ status: 'restricted', hidden_reason: null });
  });

  test('a hide the suspension did not make stays; an ended restriction needs no unhide', async () => {
    const userId = await member('suspended', 'restricted');
    const ended = await sanction(userId, 'suspended', -1);
    await expireRestrictions(worker, { onlyIds: [ended] });
    expect(await accountOf(userId)).toEqual({ status: 'active', hidden_reason: 'restricted' });
    const restricted = await member('restricted');
    const done = await sanction(restricted, 'restricted', -1);
    const out = await expireRestrictions(worker, { onlyIds: [done] });
    expect(out.expired[0]).toMatchObject({ kind: 'restricted', status: 'active', creditedDays: 0 });
  });

  test('two runs at once lift each sanction once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1)
      ids.push(await sanction(await member('restricted'), 'restricted', -1));
    const [a, b] = await Promise.all([
      expireRestrictions(worker, { onlyIds: ids, batchSize: 2 }),
      expireRestrictions(worker, { onlyIds: ids, batchSize: 2 }),
    ]);
    const lifted = [...a.expired, ...b.expired].map((e) => e.id).sort();
    expect(lifted).toEqual([...ids].sort());
    // One ledger row and one audit row per lift, never two.
    const [actions] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM moderation_actions
       WHERE action = 'lift_restriction'
         AND target_user_id IN (SELECT user_id FROM account_restrictions WHERE id = ANY(${ids}::uuid[]))`;
    expect(actions!.n).toBe(6);
  });

  test('a sanction an admin holds right now is left to them', async () => {
    const userId = await member('restricted');
    const held = await sanction(userId, 'restricted', -1);
    let outcome: Awaited<ReturnType<typeof expireRestrictions>> | undefined;
    await worker.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM account_restrictions WHERE id = ${held} FOR UPDATE`;
      // The member's row is free, the sanction is locked: the run skips it and ends.
      // A second actor on purpose (P-1411): the run must meet the lock held here.
      outcome = await outsideTransaction(() => expireRestrictions(worker, { onlyIds: [held] }));
    });
    expect(outcome!.expired).toEqual([]);
    expect((await rowOf(held)).lifted).toBe(false);
  });

  test('a candidate whose end moved into the future meanwhile is not lifted', async () => {
    const userId = await member('restricted');
    const id = await sanction(userId, 'restricted', -1);
    await worker.sql`UPDATE account_restrictions SET ends_at = now() + interval '5 hours' WHERE id = ${id}`;
    expect(
      await expireOne(worker, { id, user_id: userId, kind: 'restricted' }, noExpiryBilling),
    ).toBeNull();
    expect((await rowOf(id)).lifted).toBe(false);
  });

  test('an ended suspension of a banned member keeps the profile hidden and the ban', async () => {
    const userId = await member('suspended', 'suspended');
    const ended = await sanction(userId, 'suspended', -1);
    await sanction(userId, 'banned', null);
    await worker.sql`UPDATE users SET status = 'banned' WHERE id = ${userId}`;
    await expireRestrictions(worker, { onlyIds: [ended] });
    expect((await rowOf(ended)).lifted).toBe(true);
    expect(await accountOf(userId)).toEqual({ status: 'banned', hidden_reason: 'suspended' });
  });

  test('more lost days than a credit can hold are credited as 366', async () => {
    const userId = await member('suspended', 'suspended');
    const ended = await sanction(userId, 'suspended', -1);
    await expireRestrictions(worker, {
      onlyIds: [ended],
      billing: { ...noExpiryBilling, lostPaidDays: () => Promise.resolve(500) },
    });
    expect(await rowOf(ended)).toEqual({ lifted: true, credited: 366 });
  });

  // The member's row is locked first (the order of the API's admin lift), so a lift waits for an
  // admin transaction holding the member; racing them does not overlap reliably, so the lock is
  // held from another connection, as #385's and #390's tests do.
  test("a lift waits for the member's row, then goes through", async () => {
    // A member whose status does not change, so only the lock itself can make the lift wait.
    const userId = await member('active');
    const ended = await sanction(userId, 'restricted', -1);
    let settled = false;
    let pending: Promise<unknown> | undefined;
    await worker.sql.begin(async (tx) => {
      // FOR NO KEY UPDATE, as an admin's status write holds it: the lift's own FOR UPDATE waits
      // for it, while the foreign-key checks of its inserts (KEY SHARE) would not.
      await tx`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
      // A second actor on purpose (P-1411): the lift must wait for the lock held here.
      pending = outsideTransaction(() =>
        expireRestrictions(worker, { onlyIds: [ended] }).then((outcome) => {
          settled = true;
          return outcome;
        }),
      );
      await Bun.sleep(750);
      expect(settled).toBe(false);
    });
    await pending;
    expect((await rowOf(ended)).lifted).toBe(true);
  });

  test('a failed follow-up after commit is logged; the lift stands', async () => {
    const userId = await member('restricted');
    const ended = await sanction(userId, 'restricted', -1);
    const logger = recordingLogger();
    await expireRestrictions(worker, {
      onlyIds: [ended],
      logger,
      accountSignal: {
        // P-1328: a canary in the message; the log line carries the driver code only.
        changed: () =>
          Promise.reject(
            Object.assign(new Error('redis down canary.member@example.com +447700900123'), {
              code: 'ECONNRESET',
            }),
          ),
        close: () => {},
      },
    });
    expect((await rowOf(ended)).lifted).toBe(true);
    expect(
      logger.lines.find((line) => line.message === 'restriction expiry follow-up failed')?.fields,
    ).toEqual({ restriction_id: ended, error: 'ECONNRESET' });
    expect(JSON.stringify(logger.lines)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(logger.lines)).not.toContain('447700900123');
  });
});
