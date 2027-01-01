import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FlutterwaveQueryError,
  type Chargeback,
  type FlutterwaveChargebacks,
} from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { createBillingDisputesSync } from '../jobs/billing-disputes-sync';
import { recordingLogger } from '../platform/test-support';
import { CHARGEBACK_CASE_SLA_KEY, DEFAULT_CHARGEBACK_CASE_SLA_MINUTES } from './chargeback-case';
import {
  CHARGEBACK_UNMATCHED_TYPE,
  DISPUTE_DUE_TYPE,
  disputeStatusOf,
  syncDisputes,
  WINDOW_DAYS,
} from './disputes-sync';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-08b (P-0520; ADM A20; rule 23; TRX-308) on PostgreSQL: Flutterwave's chargebacks are
// copied into `disputes` hourly, their status only moving forward; an admin's decision is applied
// at Flutterwave once, after reading what Flutterwave shows; the admins who handle disputes are
// alerted to an unmatched chargeback and to an open dispute nearly due. The fake answers as the
// documented calls do.

describe.skipIf(!databaseTestsReady)('billing.disputes_sync and dispute decisions', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const logger = recordingLogger();
  const users: string[] = [];
  const events: string[] = [];
  const admin = crypto.randomUUID();
  const NOW = new Date('2026-12-15T12:00:00Z');
  const inHours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();

  /** Flutterwave's chargebacks, by id; what decide() was asked; how it answers. */
  const shown = new Map<string, Chargeback>();
  const decided: [string, string, string][] = [];
  let decideAnswer: 'ok' | 400 | 429 | 503 = 'ok';
  /** Every chargeback looked up, in order. */
  const looked: string[] = [];
  const listed: string[] = [];
  const chargebacks: FlutterwaveChargebacks = {
    list: (page, from) => {
      listed.push(`${page}:${from}`);
      const all = [...shown.values()];
      const items = all.slice((page - 1) * 2, page * 2);
      return Promise.resolve({ items, totalPages: Math.max(1, Math.ceil(all.length / 2)) });
    },
    find: (id) => {
      looked.push(id);
      return Promise.resolve(shown.get(id) ?? null);
    },
    decide: (id, action, comment) => {
      if (decideAnswer !== 'ok') return Promise.reject(new FlutterwaveQueryError(decideAnswer));
      decided.push([id, action, comment]);
      const cb = shown.get(id);
      if (cb) shown.set(id, { ...cb, status: action === 'accept' ? 'accepted' : 'declined' });
      return Promise.resolve();
    },
  };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${admin}, ${`dsp-${admin}@example.com`}, 'Test Admin', 'Tester', 'active',
              'not-a-real-hash')`;
    await owner`
      INSERT INTO admin_user_roles (admin_id, role_id)
      SELECT ${admin}, id FROM admin_roles WHERE key = 'finance'`;
  });

  afterAll(async () => {
    await eventLock.close();
    await owner`DELETE FROM admin_notifications WHERE admin_id = ${admin}::uuid`;
    await owner`DELETE FROM admin_user_roles WHERE admin_id = ${admin}::uuid`;
    await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
    if (users.length > 0) {
      // P-0870: the chargeback review cases this file's lost disputes opened.
      await owner`DELETE FROM moderation_cases WHERE source_table = 'disputes' AND source_id IN
                    (SELECT d.id FROM disputes d JOIN transactions t ON t.id = d.transaction_id
                      WHERE t.user_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM disputes WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (events.length > 0)
      await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])`;
    await owner.end();
    await worker.close();
  });

  /** A web payment of $9.75, and its Flutterwave id. */
  const paid = async () => {
    const user = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`dsp-${user}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(user);
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL ORDER BY p.id LIMIT 1`;
    const flw = String(Math.floor(Math.random() * 1e12));
    const [tx] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave', ${flw},
              ${`flutterwave:dsp-${flw}`}, 'purchase', 'succeeded', 975, 'card', 'sandbox')
      RETURNING id::text AS id`;
    return { user, transactionId: tx!.id, flw };
  };
  const chargeback = (flw: string | null, status: string, extra: Partial<Chargeback> = {}) => {
    const cb: Chargeback = {
      id: String(Math.floor(Math.random() * 1e12)),
      amountUsdCents: 975,
      status,
      stage: 'new',
      dueDate: inHours(240),
      txRef: null,
      transactionId: flw,
      comment: 'Fraudulent transaction',
      ...extra,
    };
    shown.set(cb.id, cb);
    return cb;
  };
  const dispute = async (providerId: string) =>
    (
      await owner<
        {
          id: string;
          status: string;
          amount: number;
          reason: string;
          due: Date | null;
          closed: boolean;
          submitted: boolean;
        }[]
      >`
        SELECT id::text AS id, status::text AS status, amount_usd_cents::int AS amount, reason,
               evidence_due_by AS due, closed_at IS NOT NULL AS closed,
               evidence_submitted_at IS NOT NULL AS submitted
          FROM disputes WHERE provider_dispute_id = ${providerId}`
    ).map((r) => ({ ...r }))[0];
  const alerts = async (type: string, title: string) =>
    Number(
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM admin_notifications
           WHERE admin_id = ${admin}::uuid AND type = ${type} AND title = ${title}`
      )[0]!.n,
    );
  const sync = (withClient = true) =>
    syncDisputes({
      database: worker,
      chargebacks: withClient ? chargebacks : null,
      logger,
      now: () => NOW,
    });
  /** Only this test's chargebacks are listed. */
  const only = (...ids: string[]) => {
    for (const id of [...shown.keys()]) if (!ids.includes(id)) shown.delete(id);
  };

  test("statuses: Flutterwave's to ours; one we do not know is left alone", () => {
    expect(
      ['initiated', 'pending', 'declined', 'accepted', 'won', 'lost', 'reversed'].map(
        disputeStatusOf,
      ),
    ).toEqual(['needs_response', 'needs_response', 'under_review', 'closed', 'won', 'lost', null]);
  });

  test('a run copies every page of chargebacks into disputes; an unmatched open one alerts once', async () => {
    const a = await paid();
    const b = await paid();
    const open = chargeback(a.flw, 'initiated', { amountUsdCents: 99_999 });
    const won = chargeback(b.flw, 'won', { comment: null, stage: 'arbitration' });
    const stray = chargeback(String(Math.floor(Math.random() * 1e12)), 'initiated');
    const strayClosed = chargeback(String(Math.floor(Math.random() * 1e12)), 'lost');
    const noTx = chargeback(null, 'initiated');
    const odd = chargeback(a.flw, 'reversed');
    only(open.id, won.id, stray.id, strayClosed.id, noTx.id, odd.id);
    listed.length = 0;
    const outcome = await sync();
    expect(outcome).toMatchObject({ pages: 3, seen: 6, saved: 2, unmatched: 3, unknownStatus: 1 });
    const from = new Date(NOW.getTime() - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    expect(listed).toEqual([`1:${from}`, `2:${from}`, `3:${from}`]);
    // Never more than was paid.
    expect(await dispute(open.id)).toMatchObject({
      status: 'needs_response',
      amount: 975,
      reason: 'Fraudulent transaction',
      due: new Date(inHours(240)),
      closed: false,
    });
    expect(await dispute(won.id)).toMatchObject({
      status: 'won',
      reason: 'arbitration',
      closed: true,
    });
    expect(await dispute(stray.id)).toBeUndefined();
    expect(await dispute(odd.id)).toBeUndefined();
    // The open unmatched ones (with or without a payment id) alert; a closed one does not.
    expect(await alerts(CHARGEBACK_UNMATCHED_TYPE, stray.id)).toBe(1);
    expect(await alerts(CHARGEBACK_UNMATCHED_TYPE, noTx.id)).toBe(1);
    expect(await alerts(CHARGEBACK_UNMATCHED_TYPE, strayClosed.id)).toBe(0);
    expect(logger.lines.some((e) => e.message.includes('no row for'))).toBe(true);
    expect(JSON.stringify(logger.lines)).not.toContain(stray.id);
    await sync();
    expect(await alerts(CHARGEBACK_UNMATCHED_TYPE, stray.id)).toBe(1);
  });

  test('a status only moves forward; a closed dispute never changes', async () => {
    const a = await paid();
    const cb = chargeback(a.flw, 'initiated');
    only(cb.id);
    await sync();
    await owner`UPDATE disputes SET status = 'under_review' WHERE provider_dispute_id = ${cb.id}`;
    // Flutterwave not caught up with our decline: not reopened, though the due date follows it.
    shown.set(cb.id, { ...cb, dueDate: inHours(300) });
    await sync();
    expect(await dispute(cb.id)).toMatchObject({
      status: 'under_review',
      due: new Date(inHours(300)),
    });
    shown.set(cb.id, { ...cb, status: 'lost', dueDate: null });
    await sync();
    expect(await dispute(cb.id)).toMatchObject({
      status: 'lost',
      closed: true,
      due: new Date(inHours(300)),
    });
    shown.set(cb.id, { ...cb, status: 'won' });
    await sync();
    expect((await dispute(cb.id))?.status).toBe('lost');
  });

  test('rule 23 (P-0818): a lost dispute never restricts the member by itself: no restriction, the account as it was', async () => {
    const a = await paid();
    const cb = chargeback(a.flw, 'initiated');
    only(cb.id);
    await sync();
    shown.set(cb.id, { ...cb, status: 'lost', dueDate: null });
    await sync();
    expect((await dispute(cb.id))?.status).toBe('lost');
    const [restrictions] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM account_restrictions WHERE user_id = ${a.user}::uuid`;
    expect(restrictions!.n).toBe(0);
    const [account] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${a.user}::uuid`;
    expect(account!.status).toBe('active');
  });

  /** The chargeback review cases a dispute opened (P-0870), with what a moderator sees first. */
  const casesOf = async (providerId: string) =>
    (
      await owner<
        {
          kind: string;
          subject: string | null;
          country: string | null;
          status: string;
          priority: number;
          sla_minutes: number;
          auto_decided: boolean;
        }[]
      >`
        SELECT c.kind::text AS kind, c.subject_user_id::text AS subject,
               c.country::text AS country, c.status::text AS status, c.priority,
               (extract(epoch FROM c.sla_due_at - c.created_at) / 60)::int AS sla_minutes,
               c.auto_decided
          FROM moderation_cases c JOIN disputes d ON d.id = c.source_id
         WHERE c.source_table = 'disputes' AND d.provider_dispute_id = ${providerId}`
    ).map((r) => ({ ...r }));
  const restrictionsOf = async (user: string) =>
    (
      await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM account_restrictions WHERE user_id = ${user}::uuid`
    )[0]!.n;
  const noticesOf = async (user: string) =>
    (
      await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM notifications WHERE user_id = ${user}::uuid`
    )[0]!.n;

  test('rule 23 (P-0870): a lost dispute opens one chargeback review case for its member; nothing is applied', async () => {
    const a = await paid();
    await owner`UPDATE users SET country = 'NG' WHERE id = ${a.user}::uuid`;
    const cb = chargeback(a.flw, 'initiated');
    only(cb.id);
    expect((await sync()).casesOpened).toBe(0);
    expect(await casesOf(cb.id)).toEqual([]);
    shown.set(cb.id, { ...cb, status: 'lost', dueDate: null });
    expect((await sync()).casesOpened).toBeGreaterThanOrEqual(1);
    expect(await casesOf(cb.id)).toEqual([
      {
        kind: 'payment_risk',
        subject: a.user,
        country: 'NG',
        status: 'queued',
        priority: 3,
        sla_minutes: DEFAULT_CHARGEBACK_CASE_SLA_MINUTES,
        auto_decided: false,
      },
    ]);
    // Only suggested: no restriction, no notice, the account as it was.
    expect(await restrictionsOf(a.user)).toBe(0);
    expect(await noticesOf(a.user)).toBe(0);
    const [account] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${a.user}::uuid`;
    expect(account!.status).toBe('active');
    // One per dispute: the next run opens none for it.
    await sync();
    expect(await casesOf(cb.id)).toHaveLength(1);
  });

  test('rule 23 (P-0870): the case is due after billing.chargeback_case_sla_minutes; a won or open dispute opens none', async () => {
    const [before] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = ${CHARGEBACK_CASE_SLA_KEY}`;
    await owner`UPDATE remote_config SET value = '90'::jsonb WHERE key = ${CHARGEBACK_CASE_SLA_KEY}`;
    try {
      const lost = chargeback((await paid()).flw, 'lost', { dueDate: null });
      const won = chargeback((await paid()).flw, 'won', { dueDate: null });
      const open = chargeback((await paid()).flw, 'initiated');
      only(lost.id, won.id, open.id);
      await sync();
      expect((await casesOf(lost.id)).map((c) => c.sla_minutes)).toEqual([90]);
      expect(await casesOf(won.id)).toEqual([]);
      expect(await casesOf(open.id)).toEqual([]);
    } finally {
      // As stored: owner.json keeps a number a number (a stringified one would be the string "1440").
      await owner`UPDATE remote_config SET value = ${owner.json(before!.value as postgres.JSONValue)}
                   WHERE key = ${CHARGEBACK_CASE_SLA_KEY}`;
      const [after] = await owner<{ value: unknown }[]>`
        SELECT value FROM remote_config WHERE key = ${CHARGEBACK_CASE_SLA_KEY}`;
      expect([after!.value, typeof after!.value]).toEqual([before!.value, 'number']);
    }
  });

  test('rule 23 (P-0870): a lost dispute with no case yet gets one at the next run, even with Flutterwave unset; an erased member gets none', async () => {
    const a = await paid();
    const cb = chargeback(a.flw, 'initiated');
    only(cb.id);
    await sync();
    // Lost before P-0870 shipped, or a run that stopped after saving.
    await owner`
      UPDATE disputes SET status = 'lost', closed_at = now() WHERE provider_dispute_id = ${cb.id}`;
    expect(await casesOf(cb.id)).toEqual([]);
    expect((await sync(false)).casesOpened).toBeGreaterThanOrEqual(1);
    expect(await casesOf(cb.id)).toHaveLength(1);

    const gone = await paid();
    const erased = chargeback(gone.flw, 'initiated');
    only(erased.id);
    await sync();
    await owner`UPDATE users SET deleted_at = now() WHERE id = ${gone.user}::uuid`;
    shown.set(erased.id, { ...erased, status: 'lost', dueDate: null });
    await sync();
    expect((await dispute(erased.id))?.status).toBe('lost');
    expect(await casesOf(erased.id)).toEqual([]);
  });

  test('an open dispute within a day of its due date alerts once; later or applied ones do not', async () => {
    const soon = chargeback((await paid()).flw, 'initiated', { dueDate: inHours(12) });
    const later = chargeback((await paid()).flw, 'initiated', { dueDate: inHours(72) });
    // Decided and sent before it came near its due date (Flutterwave then moved the date in).
    const sent = chargeback((await paid()).flw, 'initiated', { dueDate: inHours(240) });
    only(soon.id, later.id, sent.id);
    await sync();
    await owner`
      UPDATE disputes SET evidence_submitted_at = now(), evidence_due_by = ${inHours(6)}::timestamptz
       WHERE provider_dispute_id = ${sent.id}`;
    // Without the key nothing is listed, but the alerts still run.
    const outcome = await sync(false);
    expect(outcome).toMatchObject({ pages: 0, seen: 0 });
    const [s, l, d] = [await dispute(soon.id), await dispute(later.id), await dispute(sent.id)];
    expect(await alerts(DISPUTE_DUE_TYPE, s!.id)).toBe(1);
    expect(await alerts(DISPUTE_DUE_TYPE, l!.id)).toBe(0);
    expect(await alerts(DISPUTE_DUE_TYPE, d!.id)).toBe(0);
    await sync(false);
    expect(await alerts(DISPUTE_DUE_TYPE, s!.id)).toBe(1);
    const [link] = await owner<{ link: string; priority: number }[]>`
      SELECT link, priority FROM admin_notifications
       WHERE admin_id = ${admin}::uuid AND type = ${DISPUTE_DUE_TYPE} AND title = ${s!.id}`;
    expect({ ...link }).toEqual({ link: `/revenue/disputes/${s!.id}`, priority: 1 });
  });

  test('the lookback and the alert window are billing.disputes_lookback_days and dispute_due_alert_hours, read per run (P-1008)', async () => {
    const set = (key: string, value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`;
    const near = chargeback((await paid()).flw, 'initiated', { dueDate: inHours(40) });
    only(near.id);
    try {
      await set('billing.disputes_lookback_days', '30');
      await set('billing.dispute_due_alert_hours', '48');
      listed.length = 0;
      await sync();
      const from = new Date(NOW.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
      expect(listed[0]).toBe(`1:${from}`);
      // Due in 40 hours: inside a 48-hour window, outside the coded 24.
      expect(await alerts(DISPUTE_DUE_TYPE, (await dispute(near.id))!.id)).toBe(1);
    } finally {
      await set('billing.disputes_lookback_days', '180');
      await set('billing.dispute_due_alert_hours', '24');
    }
  });

  test('the job: lists with the key; without it says so, still alerting', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    const lines = recordingLogger();
    await createBillingDisputesSync({ chargebacks: () => chargebacks }).handle(
      {},
      { database: worker, logger: lines },
    );
    expect(await dispute(cb.id)).toMatchObject({ status: 'needs_response' });
    expect(lines.lines.at(-1)).toMatchObject({
      level: 'info',
      message: 'billing.disputes_sync finished',
      fields: { pages: 1, seen: 1, saved: 1 },
    });
    const waiting = recordingLogger();
    await createBillingDisputesSync({ chargebacks: () => null }).handle(
      {},
      { database: worker, logger: waiting },
    );
    expect(waiting.lines.map((l) => [l.level, l.message])).toEqual([
      ['warn', 'billing.disputes_sync is waiting: Flutterwave is not configured'],
      ['info', 'billing.disputes_sync finished'],
    ]);
  });

  // --------------------------------------------------------------------------------------------
  // The decision, applied by billing.sync
  // --------------------------------------------------------------------------------------------
  const run = (ids: string[], withClient = true) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        chargebacks: withClient ? chargebacks : null,
        logger,
        notify: () => Promise.resolve(),
      },
      { onlyEvents: ids },
    );
  /** A dispute decided by an admin and its hand-off, as the API writes them. */
  const decide = async (providerId: string, decision: 'accepted' | 'declined') => {
    const row = await dispute(providerId);
    await owner`
      UPDATE disputes SET decision = ${decision}, decided_at = now() WHERE id = ${row!.id}::uuid`;
    const [event] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`dispute:${row!.id}`}, 'dispute.decision', true,
              ${JSON.stringify({
                source: 'dispute',
                data: { dispute_id: row!.id, comment: 'Service was delivered; receipt attached.' },
              })}::jsonb)
      RETURNING id::text AS id`;
    events.push(event!.id);
    return event!.id;
  };
  const again = async (eventId: string) => {
    await owner`UPDATE webhook_events SET status = 'received' WHERE id = ${eventId}::uuid`;
    return run([eventId]);
  };
  const attempt = async (eventId: string) =>
    (
      await owner<{ status: string; log: { error: string; permanent?: boolean }[] }[]>`
        SELECT status, attempt_log AS log FROM webhook_events WHERE id = ${eventId}::uuid`
    )[0]!;

  test('a decline is sent once with the comment: under review, evidence submitted', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    decided.length = 0;
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(decided).toEqual([[cb.id, 'decline', 'Service was delivered; receipt attached.']]);
    expect(await dispute(cb.id)).toMatchObject({ status: 'under_review', submitted: true });
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(decided).toHaveLength(1);
  });

  test('an accept: closed; one Flutterwave shows decided already is recorded, not sent', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'accepted');
    decided.length = 0;
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(decided).toEqual([[cb.id, 'accept', 'Service was delivered; receipt attached.']]);
    expect(await dispute(cb.id)).toMatchObject({
      status: 'closed',
      closed: true,
      submitted: false,
    });

    const known = chargeback((await paid()).flw, 'initiated');
    only(known.id);
    await sync();
    const knownEvent = await decide(known.id, 'declined');
    // Decided at Flutterwave meanwhile (an earlier attempt whose answer was lost).
    shown.set(known.id, { ...known, status: 'declined' });
    decided.length = 0;
    expect(await run([knownEvent])).toMatchObject({ processed: 1 });
    expect(decided).toEqual([]);
    expect(await dispute(known.id)).toMatchObject({ status: 'under_review', submitted: true });
  });

  test('rule 23 (P-0870): a decision Flutterwave already shows lost records it and opens the case, once', async () => {
    const a = await paid();
    const cb = chargeback(a.flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    shown.set(cb.id, { ...cb, status: 'lost' });
    decided.length = 0;
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(decided).toEqual([]);
    expect(await dispute(cb.id)).toMatchObject({ status: 'lost', closed: true });
    expect(await casesOf(cb.id)).toMatchObject([
      { kind: 'payment_risk', subject: a.user, status: 'queued' },
    ]);
    expect(await restrictionsOf(a.user)).toBe(0);
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    await sync();
    expect(await casesOf(cb.id)).toHaveLength(1);
  });

  test('Flutterwave asking us to slow down (429) is retried, never left to an admin', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    decideAnswer = 429;
    expect(await run([eventId])).toMatchObject({ failed: 1 });
    const last = (await attempt(eventId)).log.at(-1);
    expect(last).toMatchObject({ error: 'FlutterwaveQueryError' });
    expect(last?.permanent).toBeUndefined();
    decideAnswer = 'ok';
    decided.length = 0;
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(decided).toEqual([[cb.id, 'decline', 'Service was delivered; receipt attached.']]);
  });

  test('a dispute already submitted is neither looked up nor sent again', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    await owner`UPDATE disputes SET evidence_submitted_at = now() WHERE provider_dispute_id = ${cb.id}`;
    looked.length = 0;
    decided.length = 0;
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(looked).toEqual([]);
    expect(decided).toEqual([]);
  });

  test('a refusal is left to an admin; a provider error or a missing key waits for a retry', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    decideAnswer = 503;
    expect(await run([eventId])).toMatchObject({ failed: 1 });
    expect((await attempt(eventId)).log.at(-1)).toMatchObject({ error: 'FlutterwaveQueryError' });
    expect((await attempt(eventId)).log.at(-1)?.permanent).toBeUndefined();
    decideAnswer = 400;
    expect(await again(eventId)).toMatchObject({ failed: 1 });
    expect((await attempt(eventId)).log.at(-1)).toMatchObject({
      error: 'provider_refused_400',
      permanent: true,
    });
    decideAnswer = 'ok';
    expect(await dispute(cb.id)).toMatchObject({ status: 'needs_response', submitted: false });
    await owner`UPDATE webhook_events SET status = 'received' WHERE id = ${eventId}::uuid`;
    expect(await run([eventId], false)).toMatchObject({ waiting: true, processed: 0 });
    expect((await attempt(eventId)).status).toBe('received');
  });

  test('a chargeback Flutterwave no longer shows, or a dispute not decided, is refused', async () => {
    const cb = chargeback((await paid()).flw, 'initiated');
    only(cb.id);
    await sync();
    const eventId = await decide(cb.id, 'declined');
    shown.delete(cb.id);
    expect(await run([eventId])).toMatchObject({ failed: 1 });
    expect((await attempt(eventId)).log.at(-1)).toMatchObject({
      error: 'dispute_not_in_provider',
      permanent: true,
    });
    const [undecided] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`dispute:${crypto.randomUUID()}`}, 'dispute.decision', true,
              ${JSON.stringify({ source: 'dispute', data: { dispute_id: crypto.randomUUID() } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(undecided!.id);
    expect(await run([undecided!.id])).toMatchObject({ failed: 1 });
    expect((await attempt(undecided!.id)).log.at(-1)).toMatchObject({
      error: 'dispute_not_decided',
    });
    const [unreadable] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`dispute:${crypto.randomUUID()}`}, 'dispute.decision', true,
              ${JSON.stringify({ source: 'dispute', data: {} })}::jsonb)
      RETURNING id::text AS id`;
    events.push(unreadable!.id);
    expect(await run([unreadable!.id])).toMatchObject({ failed: 1 });
    expect((await attempt(unreadable!.id)).log.at(-1)).toMatchObject({ error: 'unreadable_event' });
  });
});
