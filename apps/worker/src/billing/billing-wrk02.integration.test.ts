import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import type { ProviderSubscriber } from '@1minitman/billing';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { recordingLogger } from '../platform/test-support';
import {
  billingReconcile,
  briefingRefresh,
  createBillingReconcile,
  createEntitlementsReconcile,
  createInvoicesRender,
  invoiceStorageFromProcess,
  lapsePurge,
} from '../jobs/billing-jobs';
import { runBillingReconcile } from './billing-reconcile';
import { runBriefingRefresh } from './briefing-refresh';
import {
  DRIFT_REASON,
  reconcileRestoreId,
  runEntitlementsReconcile,
  setReconcileBatchForTest,
} from './entitlements-reconcile';
import { invoiceKey, runInvoices } from './invoices';
import { runLapsePurge, setPurgeBatchForTest } from './lapse-purge';

// MOD-10-WRK-02 (P-0526; TRX-313) on PostgreSQL: a drifted role repaired with a provider re-read,
// the lapse purge under a legal hold and after a re-subscribe, the GD3 refresh, the daily
// reconciliation, and invoices numbered once and rendered to a stand-in bucket. Every run is
// scoped to the rows a test made (`onlyUsers`): the suites share a database.

const DAY = 86_400_000;
const NOW = new Date();

describe.skipIf(!databaseTestsReady || !migrationUrl)('MOD-10-WRK-02 billing jobs', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const admins: string[] = [];
  const logger = recordingLogger();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    const ids = `{${members.join(',')}}`;
    if (members.length > 0) {
      await owner`DELETE FROM webhook_events WHERE event_id LIKE ANY (
                    SELECT 'restore:' || m || ':%' FROM unnest(${ids}::text[]) m)`;
      await owner`DELETE FROM reconciliation_items WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${ids}::uuid[]))
                    OR provider_transaction_id LIKE 'wrk02-%'`;
      await owner`DELETE FROM legal_holds WHERE scope_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM invoices WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM lapse_choices WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    if (admins.length > 0) {
      const a = `{${admins.join(',')}}`;
      await owner`DELETE FROM admin_notifications WHERE admin_id = ANY(${a}::uuid[])`;
      await owner`DELETE FROM admin_user_roles WHERE admin_id = ANY(${a}::uuid[])`;
      await owner`DELETE FROM admin_users WHERE id = ANY(${a}::uuid[])`;
    }
    await owner`DELETE FROM reconciliation_runs r WHERE NOT EXISTS
                  (SELECT 1 FROM reconciliation_items i WHERE i.first_run_id = r.id)
                  AND r.items::text LIKE '%wrk02-%'`;
    await owner.end();
    await worker.close();
  });

  const member = async (role: 'ACTIVE' | 'CLASSIC' | 'SUPER' = 'ACTIVE') => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`w2-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    if (role !== 'ACTIVE') {
      const plan = role === 'SUPER' ? 'gold' : 'premium';
      await setMemberRoleForTest(
        id,
        {
          role,
          plan,
          grant: { source: 'admin_comp', plan, endsAt: new Date(NOW.getTime() + 30 * DAY) },
        },
        migrationUrl,
      );
    }
    return id;
  };

  const financeAdmin = async () => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`w2-fin-${id}@example.com`}, 'Test Admin', 'fin', 'active', 'not-a-real-hash')`;
    await owner`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, granted_at)
      SELECT ${id}, r.id, 'global', now() FROM admin_roles r WHERE r.key = 'finance'`;
    admins.push(id);
    return id;
  };

  const priceOf = async (product: string, provider: string) =>
    (
      await owner<{ id: string; product_id: number }[]>`
        SELECT pr.id::text AS id, pr.product_id FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE p.code = ${product} AND pr.provider = ${provider}::payment_provider_t
         ORDER BY pr.version DESC LIMIT 1`
    )[0]!;

  const subscription = async (user: string, provider: string) => {
    const price = await priceOf('premium_monthly', provider);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${user}, 'premium', ${price.id}, ${provider}::payment_provider_t, ${`w2-${user}`},
              'lapsed', ${new Date(NOW.getTime() - 40 * DAY)}, ${new Date(NOW.getTime() - 10 * DAY)})
      RETURNING id::text AS id`;
    return row!.id;
  };

  const charge = async (
    user: string,
    over: {
      provider?: string;
      product?: string;
      kind?: string;
      status?: string;
      amount?: number;
      credit?: number;
      txId?: string;
      at?: Date;
      environment?: string;
    } = {},
  ) => {
    const provider = over.provider ?? 'flutterwave';
    const price = await priceOf(over.product ?? 'premium_monthly', provider);
    const txId = over.txId ?? `wrk02-${crypto.randomUUID()}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents,
                                proration_credit_usd_cents, payment_method, occurred_at, environment)
      VALUES (${user}, ${price.product_id}, ${price.id}, ${provider}::payment_provider_t, ${txId},
              ${`${provider === 'flutterwave' ? 'flutterwave' : 'revenuecat'}:${txId}`},
              ${over.kind ?? 'purchase'}::transaction_kind_t,
              ${over.status ?? 'succeeded'}::transaction_status_t, ${over.amount ?? 250},
              ${over.credit ?? 0}, ${provider === 'flutterwave' ? 'card' : 'store'}::pay_method_t,
              ${over.at ?? NOW}, ${over.environment ?? 'production'})
      RETURNING id::text AS id`;
    return { id: row!.id, txId };
  };

  describe('entitlements.reconcile', () => {
    test('a drifted role is repaired through refresh_member_role, with a restore for a billed member', async () => {
      const admin = await financeAdmin();
      // Cached as Premium with no grant behind it: v_role_drift lists both.
      const plain = await member();
      const billed = await member();
      await subscription(billed, 'app_store');
      for (const id of [plain, billed]) {
        await setMemberRoleForTest(id, { role: 'CLASSIC', plan: 'premium' }, migrationUrl);
      }
      const drifted = await owner`
        SELECT 1 FROM v_role_drift WHERE user_id = ANY(${`{${plain},${billed}}`}::uuid[])`;
      expect(drifted.length).toBe(2);

      setReconcileBatchForTest(1);
      const told: string[] = [];
      const runId = crypto.randomUUID();
      const run = () =>
        runEntitlementsReconcile(
          { database: worker, logger, notify: (m) => (told.push(m), Promise.resolve()) },
          { runId, onlyUsers: [plain, billed] },
        );
      const outcome = await run();
      setReconcileBatchForTest(200);
      expect(outcome).toMatchObject({ drifted: 2, repaired: 2, resyncs: 1 });
      expect(outcome.notified).toBeGreaterThanOrEqual(1);
      expect(told.sort()).toEqual([plain, billed].sort());

      const after = await owner<{ id: string; role: string; plan: string }[]>`
        SELECT id::text AS id, role::text AS role, plan::text AS plan FROM users
         WHERE id = ANY(${`{${plain},${billed}}`}::uuid[])`;
      expect(after.map((r) => [r.role, r.plan])).toEqual([
        ['ACTIVE', 'free'],
        ['ACTIVE', 'free'],
      ]);
      const history = await owner`
        SELECT 1 FROM role_history WHERE user_id = ANY(${`{${plain},${billed}}`}::uuid[])
           AND reason = ${DRIFT_REASON} AND to_role = 'ACTIVE'`;
      expect(history.length).toBe(2);

      // The billed member's provider is re-read by billing.sync (P-0511's restore hand-off).
      const restores = await owner<
        { event_id: string; payload: { event: { app_user_id: string } } }[]
      >`
        SELECT event_id, payload FROM webhook_events
         WHERE provider = 'revenuecat' AND event_type = 'RESTORE' AND status = 'received'
           AND event_id LIKE ANY(ARRAY[${`restore:${plain}:%`}, ${`restore:${billed}:%`}])`;
      expect(restores.map((r) => r.event_id)).toEqual([reconcileRestoreId(billed, runId)]);
      expect(restores[0]!.payload.event.app_user_id).toBe(billed);

      // One notice, linking to the drift page (P-1105: it linked to `/billing`, no console route),
      // at priority 1 (P-1089, TRX-865: drift is an alert, sent out as well).
      const bell = await owner<{ link: string | null; priority: number }[]>`
        SELECT link, priority FROM admin_notifications
         WHERE admin_id = ${admin}::uuid AND type = 'billing.role_drift'`;
      expect([...bell]).toEqual([{ link: '/revenue/drift', priority: 1 }]);

      // Run twice: nothing drifts, nothing more is written.
      expect(await run()).toEqual({ drifted: 0, repaired: 0, resyncs: 0, notified: 0 });
    });

    test('a member whose role matches the grants is left alone', async () => {
      const gold = await member('SUPER');
      const before = await owner`SELECT 1 FROM role_history WHERE user_id = ${gold}::uuid`;
      const outcome = await runEntitlementsReconcile(
        { database: worker, logger, notify: () => Promise.resolve() },
        { onlyUsers: [gold] },
      );
      expect(outcome.drifted).toBe(0);
      const after = await owner`SELECT 1 FROM role_history WHERE user_id = ${gold}::uuid`;
      expect(after.length).toBe(before.length);
    });
  });

  describe('lapse.purge (rule 10)', () => {
    const asset = async (user: string, kind: 'photo' | 'clip' = 'photo') =>
      (
        await owner<{ id: string }[]>`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                    face_match, moderation_status, duration_ms)
          VALUES (${user}, ${kind}::media_kind_t, ${`w2/${user}/${crypto.randomUUID()}`},
                  ${kind === 'photo' ? 'image/jpeg' : 'video/mp4'}, 100, 'active', 'match', 'approved',
                  ${kind === 'clip' ? 10_000 : null})
          RETURNING id::text AS id`
      )[0]!.id;
    const slot = async (
      user: string,
      position: number,
      hidden: { until: Date; reason?: string } | null,
      kind: 'photo' | 'clip' = 'photo',
    ) => {
      const id = await asset(user, kind);
      await owner`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason, hidden_until)
        VALUES (${user}, ${id}, ${kind}::media_kind_t, ${position},
                ${kind === 'photo' && position === 1},
                ${hidden ? (hidden.reason ?? 'plan_lapsed') : null}, ${hidden?.until ?? null})`;
      return id;
    };
    /** Free verified (ACTIVE): 3 photos and 1 clip; slots 1–3 shown, 4 and 5 hidden. */
    const lapsedMember = async (due: boolean) => {
      const user = await member();
      const until = new Date(NOW.getTime() + (due ? -DAY : DAY));
      const shown = [
        await slot(user, 1, null),
        await slot(user, 2, null),
        await slot(user, 3, null),
      ];
      const hidden = [await slot(user, 4, { until }), await slot(user, 5, { until })];
      const clip = await slot(user, 2, { until }, 'clip');
      return { user, shown, hidden, clip };
    };
    const slotsOf = async (user: string) =>
      owner<{ media_id: string; hidden_reason: string | null }[]>`
        SELECT media_id::text AS media_id, hidden_reason FROM profile_media
         WHERE user_id = ${user}::uuid ORDER BY kind, position`;
    const deletedOf = async (ids: string[]) =>
      (
        await owner<{ id: string }[]>`
          SELECT id::text AS id FROM media_assets
           WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) AND deleted_at IS NOT NULL
             AND purge_after IS NOT NULL`
      ).map((r) => r.id);

    test('rule 10: due extras above the limit are deleted; the main photo and the shown slots stay', async () => {
      const m = await lapsedMember(true);
      setPurgeBatchForTest(1);
      const outcome = await runLapsePurge(worker, { onlyUsers: [m.user] });
      setPurgeBatchForTest(100);
      // Two photos over the 3-photo cap; the clip fits the 1-clip cap and is shown again.
      expect(outcome).toMatchObject({ deleted: 2, restored: 1, held: 0 });
      const slots = await slotsOf(m.user);
      expect(slots.map((s) => s.media_id)).toEqual([...m.shown, m.clip]);
      expect(slots.every((s) => s.hidden_reason === null)).toBe(true);
      expect((await deletedOf(m.hidden)).sort()).toEqual([...m.hidden].sort());
      expect(await deletedOf([...m.shown, m.clip])).toEqual([]);
      // Run twice: nothing more.
      expect(await runLapsePurge(worker, { onlyUsers: [m.user] })).toMatchObject({
        deleted: 0,
        restored: 0,
      });
    });

    test('for one member, only the slot past hidden_until goes; one not yet due stays hidden', async () => {
      const user = await member();
      for (const position of [1, 2, 3]) await slot(user, position, null);
      const due = await slot(user, 4, { until: new Date(NOW.getTime() - DAY) });
      const later = await slot(user, 5, { until: new Date(NOW.getTime() + DAY) });
      expect(await runLapsePurge(worker, { onlyUsers: [user] })).toMatchObject({
        deleted: 1,
        restored: 0,
      });
      const slots = await slotsOf(user);
      expect(slots.some((s) => s.media_id === due)).toBe(false);
      expect(slots.find((s) => s.media_id === later)?.hidden_reason).toBe('plan_lapsed');
      expect(await deletedOf([due])).toEqual([due]);
      expect(await deletedOf([later])).toEqual([]);
    });

    test('P-0886: an upgrade never completed: a pending_upgrade slot past hidden_until goes with its asset; a moderation or member hide past its date never does', async () => {
      const user = await member();
      for (const position of [1, 2, 3]) await slot(user, position, null);
      const past = new Date(NOW.getTime() - DAY);
      const waited = await slot(user, 4, { until: past, reason: 'pending_upgrade' });
      const moderated = await slot(user, 5, { until: past, reason: 'moderation' });
      const own = await slot(user, 6, { until: past, reason: 'member' });
      const notYet = await slot(user, 7, {
        until: new Date(NOW.getTime() + DAY),
        reason: 'pending_upgrade',
      });
      expect(await runLapsePurge(worker, { onlyUsers: [user] })).toMatchObject({
        deleted: 1,
        restored: 0,
      });
      const slots = await slotsOf(user);
      expect(slots.some((s) => s.media_id === waited)).toBe(false);
      expect(await deletedOf([waited])).toEqual([waited]);
      expect(
        [moderated, own, notYet].map((id) => slots.find((s) => s.media_id === id)?.hidden_reason),
      ).toEqual(['moderation', 'member', 'pending_upgrade']);
      expect(await deletedOf([moderated, own, notYet])).toEqual([]);
    });

    test('extras not yet due stay hidden', async () => {
      const m = await lapsedMember(false);
      expect(await runLapsePurge(worker, { onlyUsers: [m.user] })).toMatchObject({
        deleted: 0,
        restored: 0,
      });
      expect((await slotsOf(m.user)).filter((s) => s.hidden_reason === 'plan_lapsed').length).toBe(
        3,
      );
    });

    test('a legal hold (even one waiting for approval) keeps every slot', async () => {
      const admin = await financeAdmin();
      const m = await lapsedMember(true);
      await owner`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${m.user}, 'w2 test hold', ${admin}, now() + interval '30 days',
                'pending_approval')`;
      expect(await runLapsePurge(worker, { onlyUsers: [m.user] })).toMatchObject({
        deleted: 0,
        restored: 0,
        held: 1,
      });
      expect((await slotsOf(m.user)).length).toBe(6);
      expect(await deletedOf(m.hidden)).toEqual([]);
    });

    test('a member entitled again (re-subscribed) gets the due slots back instead', async () => {
      const m = await lapsedMember(true);
      await setMemberRoleForTest(
        m.user,
        {
          role: 'CLASSIC',
          plan: 'premium',
          grant: { source: 'admin_comp', plan: 'premium', endsAt: new Date(NOW.getTime() + DAY) },
        },
        migrationUrl,
      );
      expect(await runLapsePurge(worker, { onlyUsers: [m.user] })).toMatchObject({
        deleted: 0,
        restored: 3,
      });
      expect((await slotsOf(m.user)).every((s) => s.hidden_reason === null)).toBe(true);
      expect(await deletedOf(m.hidden)).toEqual([]);
    });

    test('a BL6 choice is deleted 90 days after its hide_until, not before, and not under a hold', async () => {
      const admin = await financeAdmin();
      const [old, recent, held] = [await member(), await member(), await member()];
      for (const [user, daysAgo] of [
        [old, 120],
        [recent, 60],
        [held, 120],
      ] as const) {
        const sub = await subscription(user, 'flutterwave');
        const created = new Date(NOW.getTime() - (daysAgo + 30) * DAY);
        await owner`
          INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, hide_until, created_at)
          VALUES (${user}, ${sub}, 'premium', 'ACTIVE', ${new Date(NOW.getTime() - daysAgo * DAY)}, ${created})`;
      }
      await owner`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${held}, 'w2 test hold', ${admin}, now() + interval '30 days', 'live')`;
      const outcome = await runLapsePurge(worker, { onlyUsers: [old, recent, held] });
      expect(outcome.choicesDeleted).toBe(1);
      const left = await owner<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM lapse_choices
         WHERE user_id = ANY(${`{${old},${recent},${held}}`}::uuid[])`;
      expect(left.map((r) => r.user_id).sort()).toEqual([recent, held].sort());
    });

    test('P-1398: the choice a coming lapse would use waits for it; superseded, earlier-period and lapsed ones keep the clock', async () => {
      const [live, earlier, lapsed] = [await member(), await member(), await member()];
      const price = await priceOf('premium_monthly', 'flutterwave');
      // A yearly plan cancelled early: the period began 300 days ago and ends in 65.
      const sub = async (user: string, status: string) =>
        (
          await owner<{ id: string }[]>`
            INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                       status, current_period_start, current_period_end,
                                       cancel_at_period_end, lapsed_at)
            VALUES (${user}, 'premium', ${price.id}, 'flutterwave', ${`w2-${user}`},
                    ${status}::subscription_status_t, ${new Date(NOW.getTime() - 300 * DAY)},
                    ${new Date(NOW.getTime() + 65 * DAY)}, true,
                    ${status === 'lapsed' ? NOW : null})
            RETURNING id::text AS id`
        )[0]!.id;
      // As the API writes it: hide_until 90 days from the save, so each is past its 90-day clock.
      const choice = async (user: string, subId: string, savedDaysAgo: number) =>
        (
          await owner<{ id: string }[]>`
            INSERT INTO lapse_choices (user_id, subscription_id, from_plan, to_role, hide_until,
                                       saved_at, created_at)
            VALUES (${user}, ${subId}, 'premium', 'ACTIVE',
                    ${new Date(NOW.getTime() - (savedDaysAgo - 90) * DAY)},
                    ${new Date(NOW.getTime() - savedDaysAgo * DAY)},
                    ${new Date(NOW.getTime() - savedDaysAgo * DAY)})
            RETURNING id::text AS id`
        )[0]!.id;
      const liveSub = await sub(live, 'cancelled');
      const kept = await choice(live, liveSub, 280);
      const superseded = await choice(live, liveSub, 290);
      const beforePeriod = await choice(earlier, await sub(earlier, 'cancelled'), 310);
      const afterLapse = await choice(lapsed, await sub(lapsed, 'lapsed'), 280);
      const outcome = await runLapsePurge(worker, { onlyUsers: [live, earlier, lapsed] });
      expect(outcome.choicesDeleted).toBe(3);
      const left = await owner<{ id: string }[]>`
        SELECT id::text AS id FROM lapse_choices
         WHERE id = ANY(${`{${kept},${superseded},${beforePeriod},${afterLapse}}`}::uuid[])`;
      expect(left.map((r) => r.id)).toEqual([kept]);
    });
  });

  describe('briefing.refresh (rule 21)', () => {
    const ack = async (user: string, expires: Date) => {
      await owner`
        INSERT INTO safety_briefing_acks (user_id, briefing_version, cards_viewed, acknowledged_at, expires_at)
        VALUES (${user}, '1', '{1,2,3,4}', ${new Date(expires.getTime() - 180 * DAY)}, ${expires})`;
      await owner`
        INSERT INTO upgrade_progress (user_id, flow, step) VALUES (${user}, 'gold', 'safety_briefing')
        ON CONFLICT DO NOTHING`;
    };
    const hasStep = async (user: string) =>
      (
        await owner`SELECT 1 FROM upgrade_progress
                     WHERE user_id = ${user}::uuid AND flow = 'gold' AND step = 'safety_briefing'`
      ).length === 1;

    test('rule 21: a Gold member whose tick expired sees GD3 again; a live tick and a non-Gold member do not', async () => {
      const expired = await member('SUPER');
      const live = await member('SUPER');
      const premium = await member('CLASSIC');
      await ack(expired, new Date(NOW.getTime() - DAY));
      await ack(live, new Date(NOW.getTime() + DAY));
      await ack(premium, new Date(NOW.getTime() - DAY));
      const users = [expired, live, premium];
      expect(await runBriefingRefresh(worker, { onlyUsers: users })).toEqual({ reopened: 1 });
      expect([await hasStep(expired), await hasStep(live), await hasStep(premium)]).toEqual([
        false,
        true,
        true,
      ]);
      // Once per expired tick: a second run does nothing; a new tick records the step again.
      expect(await runBriefingRefresh(worker, { onlyUsers: users })).toEqual({ reopened: 0 });
      await ack(expired, new Date(NOW.getTime() + 180 * DAY));
      expect(await runBriefingRefresh(worker, { onlyUsers: users })).toEqual({ reopened: 0 });
      expect(await hasStep(expired)).toBe(true);
    });
  });

  describe('billing.reconcile', () => {
    const yesterday = new Date(Math.floor(NOW.getTime() / DAY) * DAY - DAY / 2);

    test('Flutterwave: missing, status and amount differences tracked across runs, then resolved', async () => {
      const user = await member();
      const ok = await charge(user, { at: yesterday });
      const gone = await charge(user, { at: yesterday });
      const failedThere = await charge(user, { at: yesterday });
      const short = await charge(user, { at: yesterday, amount: 975, product: 'gold_monthly' });
      await charge(user, { at: new Date(yesterday.getTime() - 2 * DAY) }); // outside the range
      let amountThere = 900;
      const flutterwave = {
        verifyByReference: async (txRef: string) => {
          if (txRef === gone.txId) return null;
          const status = txRef === failedThere.txId ? 'failed' : 'successful';
          const amount = txRef === short.txId ? amountThere : 250;
          return { id: txRef, txRef, status, amountUsdCents: amount } as never;
        },
      };
      const deps = { database: worker, flutterwave, revenueCat: null, productionOnly: true };
      const [first] = await runBillingReconcile(deps, {
        providers: ['flutterwave'],
        onlyUsers: [user],
      });
      expect(first).toMatchObject({ provider: 'flutterwave', state: 'completed', items: 3 });
      const runId = (first as { runId: string }).runId;
      const [run] = await owner`
        SELECT status, matched, missing_provider, status_mismatch, amount_mismatch, missing_ours
          FROM reconciliation_runs WHERE id = ${runId}::uuid`;
      expect(run).toMatchObject({
        status: 'completed',
        matched: 1,
        missing_provider: 1,
        status_mismatch: 1,
        amount_mismatch: 1,
        missing_ours: 0,
      });
      const items = async () =>
        owner<{ kind: string; provider_transaction_id: string; status: string }[]>`
          SELECT kind, provider_transaction_id, status FROM reconciliation_items
           WHERE provider_transaction_id = ANY(${`{${[ok, gone, failedThere, short].map((c) => c.txId).join(',')}}`}::text[])
           ORDER BY kind`;
      expect((await items()).map((i) => [i.kind, i.provider_transaction_id, i.status])).toEqual([
        ['amount_mismatch', short.txId, 'open'],
        ['missing_provider', gone.txId, 'open'],
        ['status_mismatch', failedThere.txId, 'open'],
      ]);

      // Flutterwave corrects the amount: the next run resolves that item; the others stay open.
      amountThere = 975;
      const [second] = await runBillingReconcile(deps, {
        providers: ['flutterwave'],
        onlyUsers: [user],
      });
      expect(second).toMatchObject({ state: 'completed', items: 2, resolved: 1 });
      expect((await items()).map((i) => [i.kind, i.status])).toEqual([
        ['amount_mismatch', 'resolved'],
        ['missing_provider', 'open'],
        ['status_mismatch', 'open'],
      ]);
    });

    test('stores: a Black Badge purchase matched both ways through RevenueCat', async () => {
      const user = await member();
      const known = await charge(user, {
        provider: 'google_play',
        product: 'black_badge',
        amount: 100,
        at: yesterday,
      });
      const unknown = await charge(user, {
        provider: 'google_play',
        product: 'black_badge',
        amount: 100,
        at: yesterday,
      });
      await charge(user, {
        provider: 'google_play',
        product: 'black_badge',
        amount: 100,
        at: yesterday,
        environment: 'sandbox',
      });
      const theirsOnly = `wrk02-${crypto.randomUUID()}`;
      const subscriber: ProviderSubscriber = {
        subscriptions: {},
        purchases: {
          black_badge: [
            {
              storeTransactionId: known.txId,
              purchasedAt: yesterday.toISOString(),
              store: 'google_play',
              sandbox: false,
            },
            {
              storeTransactionId: theirsOnly,
              purchasedAt: yesterday.toISOString(),
              store: 'google_play',
              sandbox: false,
            },
          ],
        },
      };
      const revenueCat = { subscriber: async () => subscriber };
      const results = await runBillingReconcile(
        { database: worker, flutterwave: null, revenueCat, productionOnly: true },
        { providers: ['google_play', 'flutterwave'], onlyUsers: [user] },
      );
      expect(results.map((r) => r.state)).toEqual(['completed', 'not_configured']);
      const rows = await owner<{ kind: string; provider_transaction_id: string }[]>`
        SELECT kind, provider_transaction_id FROM reconciliation_items
         WHERE first_run_id = ${(results[0] as { runId: string }).runId}::uuid ORDER BY kind`;
      expect(rows.map((r) => [r.kind, r.provider_transaction_id])).toEqual([
        ['missing_ours', theirsOnly],
        ['missing_provider', unknown.txId],
      ]);
    });

    test('a provider that fails leaves a failed run and no item', async () => {
      const user = await member();
      await charge(user, { at: yesterday });
      const flutterwave = {
        verifyByReference: async () => {
          throw new TypeError('down');
        },
      };
      const [result] = await runBillingReconcile(
        { database: worker, flutterwave, revenueCat: null, productionOnly: true },
        { providers: ['flutterwave'], onlyUsers: [user] },
      );
      expect(result).toMatchObject({ state: 'failed', error: 'TypeError' });
      const [run] = await owner`
        SELECT status, error, finished_at IS NOT NULL AS finished FROM reconciliation_runs
         WHERE id = ${(result as { runId: string }).runId}::uuid`;
      expect(run).toMatchObject({ status: 'failed', error: 'TypeError', finished: true });
    });

    // P-1086 (TRX-862; P-1082 #12): a failed provider-day run is never retried automatically.
    test('a failed run raises job.failed once by its run id; a completed run never does', async () => {
      const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
      try {
        const user = await member();
        await charge(user, { at: yesterday });
        const notifier = postgresFailureNotifier(worker);
        const down = {
          verifyByReference: async () => {
            throw new TypeError('down');
          },
        };
        const [failed] = await runBillingReconcile(
          { database: worker, flutterwave: down, revenueCat: null, productionOnly: true, notifier },
          { providers: ['flutterwave'], onlyUsers: [user] },
        );
        const runId = (failed as { runId: string }).runId;
        expect(await watcher.jobFailed('billing.reconcile', runId)).toBe(1);
        // Raised again for the same run (a second pass over the results): still one.
        await notifier.jobFailed({ job: 'billing.reconcile', jobId: runId, reason: 'item_stuck' });
        expect(await watcher.jobFailed('billing.reconcile', runId)).toBe(1);
        const [ok] = await runBillingReconcile(
          {
            database: worker,
            flutterwave: { verifyByReference: async () => null },
            revenueCat: null,
            productionOnly: true,
            notifier,
          },
          { providers: ['flutterwave'], onlyUsers: [await member()] },
        );
        expect(ok).toMatchObject({ state: 'completed' });
        expect(await watcher.jobFailed('billing.reconcile', (ok as { runId: string }).runId)).toBe(
          0,
        );
      } finally {
        await watcher.remove();
      }
    });
  });

  describe('invoices.render', () => {
    test('a taken charge is numbered once, in order, then rendered; a failed render keeps its number', async () => {
      const user = await member();
      const first = await charge(user, { at: new Date(NOW.getTime() - 2000) });
      const second = await charge(user, {
        kind: 'upgrade',
        product: 'gold_monthly',
        amount: 808,
        credit: 167,
        status: 'refunded',
        at: new Date(NOW.getTime() - 1000),
      });
      await charge(user, { status: 'failed' }); // nothing taken: no receipt
      await charge(user, { kind: 'refund', amount: 250 }); // not a charge
      const s3 = startLocalS3();
      let failing = true;
      const target = {
        endpoint: s3.endpoint,
        credentials: { ...s3.credentials, region: 'auto' },
        bucket: 'invoice-documents',
        fetch: (async (input: string | URL | Request, init?: RequestInit) =>
          failing ? new Response(null, { status: 500 }) : fetch(input, init)) as typeof fetch,
      };
      const deps = {
        database: worker,
        storage: { ok: true as const, target },
        numbering: true,
      };
      const one = await runInvoices(deps, { onlyUsers: [user] });
      expect(one).toMatchObject({ numbered: 2, rendered: 0, failed: 2 });
      const invoices = async () =>
        owner<
          {
            id: string;
            transaction_id: string;
            number: string;
            key: string | null;
            total: number;
            credit: number;
            subtotal: number;
          }[]
        >`
          SELECT id::text AS id, transaction_id::text AS transaction_id, number,
                 pdf_storage_key AS key, total_usd_cents::int AS total,
                 credit_usd_cents::int AS credit, subtotal_usd_cents::int AS subtotal
            FROM invoices WHERE user_id = ${user}::uuid ORDER BY number`;
      const numbered = await invoices();
      expect(numbered.map((i) => i.transaction_id)).toEqual([first.id, second.id]);
      const [a, b] = numbered.map((i) => Number(i.number.replace(/^1MM-\d{4}-R/, '')));
      expect(b).toBeGreaterThan(a!);
      expect(numbered[1]).toMatchObject({ total: 808, credit: 167, subtotal: 975 });

      // The store comes back: the same invoices are rendered under the same numbers.
      failing = false;
      const two = await runInvoices(deps, { onlyUsers: [user] });
      expect(two).toMatchObject({ numbered: 0, rendered: 2, failed: 0 });
      const rendered = await invoices();
      expect(rendered.map((i) => i.number)).toEqual(numbered.map((i) => i.number));
      for (const i of rendered) {
        expect(i.key).toBe(invoiceKey(i.id, new Date(NOW)));
        const pdf = s3.objects.get(`invoice-documents/${i.key!}`);
        expect(new TextDecoder().decode(pdf!.body.slice(0, 8))).toBe('%PDF-1.4');
        expect(new TextDecoder().decode(pdf!.body)).toContain(`(Number: ${i.number})`);
      }
      // Run twice: nothing more.
      expect(await runInvoices(deps, { onlyUsers: [user] })).toMatchObject({
        numbered: 0,
        rendered: 0,
      });
      await s3.stop();
    });

    test('a charge not taken (failed, pending, requires_action) gets no receipt; a taken one does (#777 review)', async () => {
      const user = await member();
      for (const status of ['failed', 'pending', 'requires_action']) {
        await charge(user, { status });
      }
      const taken = await charge(user, { status: 'succeeded' });
      const outcome = await runInvoices(
        {
          database: worker,
          storage: { ok: false, missing: ['R2_BUCKET_INVOICES'] },
          numbering: true,
        },
        { onlyUsers: [user] },
      );
      expect(outcome).toMatchObject({ numbered: 1 });
      const rows = await owner<{ transaction_id: string }[]>`
        SELECT transaction_id::text AS transaction_id FROM invoices WHERE user_id = ${user}::uuid`;
      expect(rows.map((r) => r.transaction_id)).toEqual([taken.id]);
    });

    test('numbering off (production) issues no number; no bucket renders nothing', async () => {
      const user = await member();
      await charge(user);
      const outcome = await runInvoices(
        {
          database: worker,
          storage: { ok: false, missing: ['R2_BUCKET_INVOICES'] },
          numbering: false,
        },
        { onlyUsers: [user] },
      );
      expect(outcome).toEqual({
        numbered: 0,
        rendered: 0,
        failed: 0,
        numberingOff: true,
        storageMissing: true,
      });
      const rows = await owner`SELECT 1 FROM invoices WHERE user_id = ${user}::uuid`;
      expect(rows.length).toBe(0);
    });

    test('P-1083: the PDF in the member’s locale and zone: fr falls back to English labels with a French date; en in English', async () => {
      const fr = await member();
      const en = await member();
      await owner`UPDATE users SET locale = 'fr' WHERE id = ${fr}::uuid`;
      await owner`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
        VALUES (${fr}, 'Invoice', DATE '1995-01-01', 'woman', 'men', 'long_term', 'Europe/London')`;
      for (const u of [fr, en]) {
        await charge(u, { kind: 'upgrade', product: 'gold_monthly', amount: 808, credit: 167 });
      }
      // 23:30 UTC on 10 Jan 2027: the 10th in London (fr), already the 11th in Lagos (en, no profile).
      const issued = new Date('2027-01-10T23:30:00Z');
      const s3 = startLocalS3();
      const target = {
        endpoint: s3.endpoint,
        credentials: { ...s3.credentials, region: 'auto' },
        bucket: 'invoice-documents',
      };
      const outcome = await runInvoices(
        { database: worker, storage: { ok: true as const, target }, numbering: true },
        { onlyUsers: [fr, en], now: () => issued },
      );
      expect(outcome).toMatchObject({ numbered: 2, rendered: 2, failed: 0 });
      const pdfOf = async (user: string) => {
        const [row] = await owner<{ key: string; line: string }[]>`
          SELECT pdf_storage_key AS key, line_description AS line FROM invoices
           WHERE user_id = ${user}::uuid`;
        // One stored file per invoice, and the stored line stays English.
        expect(row!.line).toBe('Gold, monthly (upgrade)');
        return new TextDecoder().decode(s3.objects.get(`invoice-documents/${row!.key}`)!.body);
      };
      const shared = [
        '(Receipt)',
        '(Gold, monthly \\(upgrade\\))',
        '(Subtotal: $9.75)',
        '(Credit: -$1.67)',
        '(Total: $8.08 \\(USD\\))',
        '(Paid through: Card or bank \\(Flutterwave\\))',
      ];
      const french = await pdfOf(fr);
      for (const line of [...shared, '(Date: 10 janv. 2027)']) expect(french).toContain(line);
      const english = await pdfOf(en);
      for (const line of [...shared, '(Date: 11 Jan 2027)']) expect(english).toContain(line);
      await s3.stop();
    });
  });

  describe('the five jobs as the worker runs them', () => {
    // Unscoped runs over the shared database: only that each finishes and says so is asserted.
    const said = (message: string) => logger.lines.some((l) => l.message === message);

    test('entitlements.reconcile, lapse.purge and briefing.refresh finish', async () => {
      // One drifted member, so the run repairs (and signals) at least once.
      const drifted = await member();
      await setMemberRoleForTest(drifted, { role: 'CLASSIC', plan: 'premium' }, migrationUrl);
      await createEntitlementsReconcile({ redis: () => null }).handle(
        {},
        { database: worker, logger },
      );
      await lapsePurge.handle({}, { database: worker, logger });
      await briefingRefresh.handle({}, { database: worker, logger });
      expect(
        said('entitlements.reconcile finished') || said('entitlements.reconcile found drift'),
      ).toBe(true);
      expect(said('entitlements.reconcile found drift')).toBe(true);
      const [after] = await owner<{ role: string }[]>`
        SELECT role::text AS role FROM users WHERE id = ${drifted}::uuid`;
      expect(after!.role).toBe('ACTIVE');
      expect(said('lapse.purge finished')).toBe(true);
      expect(said('briefing.refresh finished')).toBe(true);
    });

    test('billing.reconcile without provider keys writes no run and names the providers', async () => {
      await createBillingReconcile({
        flutterwave: () => null,
        revenueCat: () => null,
        productionOnly: true,
      }).handle({}, { database: worker, logger });
      const skipped = logger.lines.find((l) => l.message === 'billing.reconcile skipped providers');
      expect(skipped?.fields).toEqual({ waiting: ['flutterwave', 'app_store', 'google_play'] });
      expect(said('billing.reconcile finished')).toBe(true);
    });

    test('billing.reconcile from the process settings: no keys here, so no provider is run', async () => {
      const before = logger.lines.length;
      await billingReconcile.handle({}, { database: worker, logger });
      const done = logger.lines
        .slice(before)
        .find((l) => l.message === 'billing.reconcile finished');
      expect(done?.fields).toEqual({
        results: [
          'flutterwave:not_configured',
          'app_store:not_configured',
          'google_play:not_configured',
        ],
      });
    });

    test('invoices.render logs a PDF it could not store, by invoice id only', async () => {
      const user = await member();
      await charge(user);
      // Numbered without a bucket, so one invoice waits for its PDF.
      await runInvoices(
        {
          database: worker,
          storage: { ok: false, missing: ['R2_BUCKET_INVOICES'] },
          numbering: true,
        },
        { onlyUsers: [user] },
      );
      const [invoice] = await owner<{ id: string }[]>`
        SELECT id::text AS id FROM invoices WHERE user_id = ${user}::uuid`;
      const before = logger.lines.length;
      await createInvoicesRender({
        storage: () => ({
          ok: true,
          target: {
            endpoint: 'http://127.0.0.1:9',
            credentials: { accessKeyId: 'id', secretAccessKey: 'key', region: 'auto' },
            bucket: 'invoice-documents',
            fetch: (async () => new Response(null, { status: 503 })) as unknown as typeof fetch,
          },
        }),
        appEnv: 'production',
        // This member's invoice and no dispute (P-1462): the pass of 100 could fill with other
        // suites' invoices, all older than this one.
        onlyUsers: [user],
        onlyDisputes: [],
      }).handle({}, { database: worker, logger });
      const failed = logger.lines
        .slice(before)
        .filter((l) => l.message === 'invoices.render could not store a PDF');
      expect(failed.map((l) => l.fields?.invoice)).toContain(invoice!.id);
      expect(failed.every((l) => l.fields?.error === 'ObjectStoreError')).toBe(true);
      const [still] = await owner<{ key: string | null }[]>`
        SELECT pdf_storage_key AS key FROM invoices WHERE id = ${invoice!.id}::uuid`;
      expect(still!.key).toBeNull();
    });

    test('invoices.render in production without a bucket numbers and renders nothing', async () => {
      const user = await member();
      await charge(user);
      await createInvoicesRender({
        storage: () => ({ ok: false, missing: ['R2_BUCKET_INVOICES'] }),
        appEnv: 'production',
        onlyUsers: [user],
        onlyDisputes: [],
      }).handle({}, { database: worker, logger });
      const waiting = logger.lines.find(
        (l) => l.message === 'invoices.render is waiting for storage',
      );
      expect(waiting?.fields).toEqual({ missing: ['R2_BUCKET_INVOICES'] });
      expect((await owner`SELECT 1 FROM invoices WHERE user_id = ${user}::uuid`).length).toBe(0);
    });

    test('the invoice bucket from the process settings', () => {
      const base = {
        WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/test',
        QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/test',
      };
      expect(invoiceStorageFromProcess(base)).toEqual({
        ok: false,
        missing: ['R2_BUCKET_INVOICES'],
      });
      expect(
        invoiceStorageFromProcess({ ...base, R2_BUCKET_INVOICES: 'staging-invoice-documents' }),
      ).toEqual({
        ok: false,
        missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
      });
      const ok = invoiceStorageFromProcess({
        ...base,
        R2_BUCKET_INVOICES: 'staging-invoice-documents',
        R2_ACCOUNT_ID: 'acct',
        R2_ACCESS_KEY_ID: 'id',
        R2_SECRET_ACCESS_KEY: 'secret',
      });
      expect(ok.ok && ok.target.bucket).toBe('staging-invoice-documents');
      expect(ok.ok && ok.target.endpoint).toBe('https://acct.r2.cloudflarestorage.com');
    });
  });
});
