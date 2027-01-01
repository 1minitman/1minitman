import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { createBillingPeriodEnd } from '../jobs/billing-jobs';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { runBillingPeriodEnd } from './period-end';
import { BillingSyncRefusal } from './sync-common';
import { applyUncancel } from './web-billing-handoffs';

// P-1285 (TRX-1059; GAP-MOD10-52, -55) on PostgreSQL with 0115's grant functions: a web cancel or
// downgrade ends at its period end (`lapsed`, grants revoked, role recomputed, N17 once), and only
// that. Every run is scoped to the members a test made (`onlyUsers`): the suites share a database.
// Rows are written as billing.sync leaves them (flutterwave-sync.ts applyPlanChange).

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** The live statuses of `uq_subs_one_live` (rule 5): what blocks a new subscription. */
const LIVE = ['trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused'];

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.period_end (P-1285)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const logger = recordingLogger();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 2, onnotice: () => {} });
  });
  afterAll(async () => {
    if (members.length > 0) {
      const ids = members;
      await owner`DELETE FROM notifications WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  /** A verified member (rule 6: Premium and Gold need the Black Badge). */
  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`pe-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };

  /**
   * A web plan as billing.sync leaves it, with its grant ending at the period end (as the sync
   * writes it). `ends` is the period end; a cancel is `cancelled`, a downgrade stays `active` with
   * the lower plan scheduled at the period end.
   */
  const plan = async (
    user: string,
    over: {
      ends: Date;
      kind?: 'cancel' | 'downgrade' | 'renewing';
      status?: string;
      provider?: string;
      plan?: 'premium' | 'gold';
    },
  ) => {
    const kind = over.kind ?? 'cancel';
    const provider = over.provider ?? 'flutterwave';
    const code = over.plan ?? (kind === 'downgrade' ? 'gold' : 'premium');
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${`${code}_monthly`} AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`;
    const status = over.status ?? (kind === 'cancel' ? 'cancelled' : 'active');
    const start = new Date(over.ends.getTime() - 30 * DAY);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end,
                                 cancel_at_period_end, cancelled_at, scheduled_plan_code,
                                 scheduled_change_at, grace_ends_at, paused_at, paused_reason,
                                 trial_start, trial_end)
      VALUES (${user}, ${code}::plan_t, ${price!.id}, ${provider}::payment_provider_t,
              ${`${Math.floor(Math.random() * 1e12)}`}, ${status}::subscription_status_t,
              ${start}, ${over.ends}, ${kind !== 'renewing'},
              ${kind === 'cancel' ? start : null},
              ${kind === 'downgrade' ? 'premium' : null}::plan_t,
              ${kind === 'downgrade' ? over.ends : null},
              ${status === 'grace' ? new Date(over.ends.getTime() + 7 * DAY) : null},
              ${status === 'paused' ? start : null}, ${status === 'paused' ? 'suspension' : null},
              ${status === 'trialing' ? start : null},
              ${status === 'trialing' ? over.ends : null})
      RETURNING id::text AS id`;
    await owner`
      SELECT grant_entitlement(${user}::uuid, 'subscription'::grant_source_t, ${row!.id}::uuid,
                               ${code}::plan_t, ${start}::timestamptz,
                               ${status === 'grace' ? new Date(over.ends.getTime() + 7 * DAY) : over.ends}::timestamptz,
                               'test'::text)`;
    return row!.id;
  };

  const run = (users: string[], at: Date = new Date(), notified: string[] = [], batch?: number) =>
    runBillingPeriodEnd(
      {
        database: worker,
        logger,
        now: () => at,
        notify: (m) => (notified.push(m), Promise.resolve()),
      },
      { onlyUsers: users, ...(batch ? { batch } : {}) },
    );

  const state = async (id: string) => {
    const [s] = await owner<
      {
        status: string;
        lapsed: boolean;
        ending: boolean;
        cancelled: boolean;
        scheduled: string | null;
        at_end: boolean;
      }[]
    >`
      SELECT status::text AS status, lapsed_at IS NOT NULL AS lapsed,
             cancel_at_period_end AS ending, cancelled_at IS NOT NULL AS cancelled,
             scheduled_plan_code::text AS scheduled,
             scheduled_change_at IS NOT NULL AS at_end
        FROM subscriptions WHERE id = ${id}::uuid`;
    const events = await owner<{ event: string; from: string | null; details: unknown }[]>`
      SELECT event::text AS event, from_plan::text AS from, details FROM subscription_events
       WHERE subscription_id = ${id}::uuid ORDER BY id`;
    const [live] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM entitlement_grants
       WHERE source_id = ${id}::uuid AND revoked_at IS NULL`;
    return { ...s!, events: events.map((e) => ({ ...e })), liveGrants: live!.n };
  };
  const planOf = async (user: string) =>
    (
      await owner<{ plan: string }[]>`SELECT plan::text AS plan FROM users WHERE id = ${user}::uuid`
    )[0]!.plan;
  const n17 = async (user: string) =>
    (
      await owner<{ key: string; params: Record<string, unknown> }[]>`
        SELECT DISTINCT dedupe_key AS key, params FROM notifications
         WHERE user_id = ${user}::uuid AND template_code = 'N17'`
    ).map((r) => ({ ...r }));
  /** What `subscribe` and the unique index read: any live row of the member's (rule 5). */
  const liveRows = async (user: string) =>
    (
      await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM subscriptions
         WHERE user_id = ${user}::uuid AND status::text = ANY(${LIVE}::text[])`
    )[0]!.n;

  test('a cancel whose period ended: lapsed, one event, grants revoked, Free, N17 once, the member may subscribe again', async () => {
    const user = await member();
    const ends = new Date(Date.now() - HOUR);
    const id = await plan(user, { ends });
    // Before the job, the ended row still blocks a new plan (the GAP-MOD10-52 defect).
    expect(await liveRows(user)).toBe(1);
    const notified: string[] = [];
    expect(await run([user], new Date(), notified)).toEqual({ cancels: 1, downgrades: 0, busy: 0 });
    expect(await state(id)).toEqual({
      status: 'lapsed',
      lapsed: true,
      // Kept as history (coordinator, 30 Dec 2026).
      ending: true,
      cancelled: true,
      scheduled: null,
      at_end: false,
      events: [
        {
          event: 'lapsed',
          from: 'premium',
          details: {
            source: 'billing.period_end',
            ended: 'cancel',
            scheduled_plan: null,
            period_end: ends.toISOString(),
          },
        },
      ],
      liveGrants: 0,
    });
    expect(await planOf(user)).toBe('free');
    // One N17 (a row per channel), keyed on the subscription and its period end.
    const notices = await n17(user);
    expect(notices.length).toBeGreaterThan(0);
    expect(new Set(notices.map((n) => n.key.replace(/:[a-z_]+$/, '')))).toEqual(
      new Set([`n17:${id}:${ends.toISOString()}`]),
    );
    expect(new Set(notices.map((n) => JSON.stringify(n.params)))).toEqual(
      new Set([JSON.stringify({ plan: 'Premium' })]),
    );
    expect(notified).toEqual([user]);
    expect(await liveRows(user)).toBe(0);
  });

  test('a downgrade whose period ended: lapsed with the scheduled plan recorded; Gold ends, Free until the lower plan is bought', async () => {
    const user = await member();
    const ends = new Date(Date.now() - HOUR);
    const id = await plan(user, { ends, kind: 'downgrade' });
    expect(await planOf(user)).toBe('free');
    expect(await run([user])).toEqual({ cancels: 0, downgrades: 1, busy: 0 });
    const after = await state(id);
    expect(after).toMatchObject({
      status: 'lapsed',
      ending: true,
      scheduled: 'premium',
      at_end: true,
      liveGrants: 0,
    });
    expect(after.events).toEqual([
      {
        event: 'lapsed',
        from: 'gold',
        details: {
          source: 'billing.period_end',
          ended: 'downgrade',
          scheduled_plan: 'premium',
          period_end: ends.toISOString(),
        },
      },
    ]);
    // GAP-MOD10-59: N17's "plan ended" wording until the owner's own copy exists.
    expect(new Set((await n17(user)).map((n) => JSON.stringify(n.params)))).toEqual(
      new Set([JSON.stringify({ plan: 'Gold' })]),
    );
    expect(await liveRows(user)).toBe(0);
  });

  test('not yet due, or still renewing: untouched, access kept', async () => {
    const user = await member();
    const later = await plan(user, { ends: new Date(Date.now() + DAY) });
    const other = await member();
    const renewing = await plan(other, {
      ends: new Date(Date.now() - HOUR),
      kind: 'renewing',
      status: 'active',
    });
    expect(await run([user, other])).toEqual({ cancels: 0, downgrades: 0, busy: 0 });
    expect(await state(later)).toMatchObject({ status: 'cancelled', events: [], liveGrants: 1 });
    expect(await planOf(user)).toBe('premium');
    expect(await state(renewing)).toMatchObject({ status: 'active', events: [] });
    expect(await n17(user)).toEqual([]);
  });

  test('grace, store and trial rows are left to their own paths', async () => {
    const ended = new Date(Date.now() - HOUR);
    const graceUser = await member();
    const grace = await plan(graceUser, { ends: ended, status: 'grace' });
    const storeUser = await member();
    const store = await plan(storeUser, { ends: ended, provider: 'app_store', status: 'active' });
    const trialUser = await member();
    const trial = await plan(trialUser, { ends: ended, status: 'trialing' });
    expect(await run([graceUser, storeUser, trialUser])).toEqual({
      cancels: 0,
      downgrades: 0,
      busy: 0,
    });
    expect((await state(grace)).status).toBe('grace');
    expect((await state(store)).status).toBe('active');
    expect((await state(trial)).status).toBe('trialing');
  });

  test('ruling 3: a paused (suspended) plan whose period ended is left alone until it resumes', async () => {
    const user = await member();
    const id = await plan(user, { ends: new Date(Date.now() - HOUR), status: 'paused' });
    expect(await run([user])).toEqual({ cancels: 0, downgrades: 0, busy: 0 });
    expect(await state(id)).toMatchObject({ status: 'paused', ending: true, events: [] });
    expect(await n17(user)).toEqual([]);
    // Once resumed (back to `cancelled`, MOD-05's resume), the next run ends it.
    await owner`UPDATE subscriptions SET status = 'cancelled', paused_at = NULL, paused_reason = NULL
                 WHERE id = ${id}::uuid`;
    expect(await run([user])).toMatchObject({ cancels: 1 });
    expect((await state(id)).status).toBe('lapsed');
  });

  test('a second run changes nothing and sends nothing', async () => {
    const user = await member();
    const id = await plan(user, { ends: new Date(Date.now() - HOUR) });
    await run([user]);
    const sent = (await n17(user)).length;
    expect(await run([user], new Date(Date.now() + HOUR))).toEqual({
      cancels: 0,
      downgrades: 0,
      busy: 0,
    });
    expect((await state(id)).events).toHaveLength(1);
    expect(await n17(user)).toHaveLength(sent);
  });

  test('an erased member: the plan ends, nothing is sent', async () => {
    const user = await member();
    const id = await plan(user, { ends: new Date(Date.now() - HOUR) });
    await owner`UPDATE users SET deleted_at = now() WHERE id = ${user}::uuid`;
    expect(await run([user])).toMatchObject({ cancels: 1 });
    expect((await state(id)).status).toBe('lapsed');
    expect(await n17(user)).toEqual([]);
  });

  test('BL1 after the run reads no plan: no live row (banner none, plan free), so subscribe is not refused', async () => {
    const user = await member();
    await plan(user, { ends: new Date(Date.now() - HOUR), kind: 'downgrade' });
    await run([user]);
    // member-billing-store reads the member's live row; web-checkout-store's `facts` the same set.
    const [bl1] = await owner<{ rows: number; plan: string }[]>`
      SELECT (SELECT count(*)::int FROM subscriptions s
               WHERE s.user_id = u.id AND s.status::text = ANY(${LIVE}::text[])) AS rows,
             u.plan::text AS plan
        FROM users u WHERE u.id = ${user}::uuid`;
    expect(bl1).toEqual({ rows: 0, plan: 'free' });
  });

  test('a page smaller than the due rows still ends every one', async () => {
    const users = [await member(), await member(), await member()];
    for (const u of users) await plan(u, { ends: new Date(Date.now() - HOUR) });
    expect(await run(users, new Date(), [], 2)).toEqual({ cancels: 3, downgrades: 0, busy: 0 });
  });

  test('race: two runs at once end each row once and send N17 once', async () => {
    const users = [await member(), await member()];
    const ids = [
      await plan(users[0]!, { ends: new Date(Date.now() - HOUR) }),
      await plan(users[1]!, { ends: new Date(Date.now() - HOUR), kind: 'downgrade' }),
    ];
    const outcomes = await Promise.all([run(users), run(users)]);
    const total = outcomes.reduce((sum, o) => sum + o.cancels + o.downgrades, 0);
    expect(total).toBe(2);
    for (const id of ids) expect((await state(id)).events).toHaveLength(1);
    for (const user of users) {
      const keys = new Set((await n17(user)).map((n) => n.key.replace(/:[a-z_]+$/, '')));
      expect(keys.size).toBe(1);
    }
  });

  const control = (activated: string[]) => ({
    activateSubscription: (id: string) => (activated.push(id), Promise.resolve()),
  });

  test('race: an uncancel holding the member’s billing lock wins; the job waits, then finds nothing due', async () => {
    const user = await member();
    // The period ends in an hour by the database's clock: the uncancel may still run.
    const ends = new Date(Date.now() + HOUR);
    const id = await plan(user, { ends });
    const activated: string[] = [];
    const during: Awaited<ReturnType<typeof run>>[] = [];
    await worker.sql.begin(async (tx) => {
      await applyUncancel(tx, control(activated), { subscription_id: id, member_id: user });
      // The job's clock is past the end, but the member is busy: the row is left for later.
      // A second actor on purpose (P-1411): the job must meet the lock held here.
      during.push(
        await outsideTransaction(() => run([user], new Date(ends.getTime() + 5 * 60_000))),
      );
    });
    expect(during).toEqual([{ cancels: 0, downgrades: 0, busy: 1 }]);
    expect(activated).toHaveLength(1);
    // After the uncancel's commit the row is not ending any more: nothing to end.
    expect(await run([user], new Date(ends.getTime() + 10 * 60_000))).toEqual({
      cancels: 0,
      downgrades: 0,
      busy: 0,
    });
    expect(await state(id)).toMatchObject({ status: 'active', ending: false, liveGrants: 1 });
  });

  test('race: once the job has ended a plan, an uncancel is refused (the period ended)', async () => {
    const user = await member();
    const id = await plan(user, { ends: new Date(Date.now() - HOUR) });
    expect(await run([user])).toMatchObject({ cancels: 1 });
    const activated: string[] = [];
    let refusal: unknown = null;
    try {
      await worker.sql.begin((tx) =>
        applyUncancel(tx, control(activated), { subscription_id: id, member_id: user }),
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(BillingSyncRefusal);
    expect(activated).toEqual([]);
    expect((await state(id)).status).toBe('lapsed');
  });

  test('the job on the real clock: opens and closes its Redis, signals the member', async () => {
    const user = await member();
    const id = await plan(user, { ends: new Date(Date.now() - HOUR) });
    const closed: string[] = [];
    const published: string[] = [];
    const job = createBillingPeriodEnd({
      redis: () => ({
        del: () => Promise.resolve(0),
        publish: (channel: string) => (published.push(channel), Promise.resolve(0)),
        close: () => void closed.push('closed'),
      }),
    });
    await job.handle({}, { database: worker, logger });
    expect((await state(id)).status).toBe('lapsed');
    expect(closed).toEqual(['closed']);
    expect(published).toContain(`ch:user:${user}`);
    // Without REDIS_URL (local only) a run still completes.
    await createBillingPeriodEnd({ redis: () => null }).handle({}, { database: worker, logger });
  });
});
