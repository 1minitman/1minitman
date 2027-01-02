import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { formatMediumDate } from '@1minitman/i18n';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  postgresFailureNotifier,
  type FailureNotifier,
  type JobFailure,
} from '../platform/failure-notifier';
import {
  createBillingGrace,
  createBillingTrialReminder,
  createWebhooksRetry,
} from '../jobs/billing-jobs';
import { runBillingGrace, setGraceBatchForTest } from './grace';
import { runTrialReminders } from './trial-reminder';
import { RETRY_BATCH, retryFailedWebhooks } from './webhooks-retry';

// MOD-10-WRK-01 (P-0521; TRX-309) on PostgreSQL with 0115's grant functions and a moved clock:
// grace days 1 to 8, store trial reminders, and the retry of failed billing webhook events. Every
// run is scoped to the rows a test made (`onlyUsers`, `onlyEvents`): the suites share a database.

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Midnight UTC yesterday: the grants made below are live now, so the role reads as the plan.
const T0 = new Date(Math.floor(Date.now() / DAY) * DAY - DAY);
// P-1083: a day as the notices now carry it, for a member with no profile (`Africa/Lagos`) in `en`.
const mediumDate = (at: Date) => formatMediumDate(at, 'en', 'Africa/Lagos');

describe.skipIf(!databaseTestsReady || !migrationUrl)('MOD-10 billing jobs', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const events: string[] = [];
  const logger = recordingLogger();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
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
    if (events.length > 0) {
      await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  /** A verified member (rule 6: Premium needs the Black Badge). */
  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`bj-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };

  /** A subscription as the sync leaves it, with its grant (ending at `ends`), as the owner. */
  const subscription = async (
    user: string,
    over: { provider?: string; status: string; graceEnds?: Date; trialEnd?: Date },
  ) => {
    const provider = over.provider ?? 'flutterwave';
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`;
    const periodEnd = over.trialEnd ?? new Date(T0.getTime() - HOUR);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end, grace_ends_at,
                                 trial_start, trial_end)
      VALUES (${user}, 'premium', ${price!.id}, ${provider}::payment_provider_t,
              ${`bj-${user}`}, ${over.status}::subscription_status_t,
              ${new Date(periodEnd.getTime() - 30 * DAY)}, ${periodEnd}, ${over.graceEnds ?? null},
              ${over.trialEnd ? new Date(over.trialEnd.getTime() - 3 * DAY) : null},
              ${over.trialEnd ?? null})
      RETURNING id::text AS id`;
    const ends = over.graceEnds ?? over.trialEnd ?? periodEnd;
    await owner`
      SELECT grant_entitlement(${user}::uuid, ${over.trialEnd ? 'trial' : 'subscription'}::grant_source_t,
                               ${row!.id}::uuid, 'premium'::plan_t,
                               ${new Date(periodEnd.getTime() - 30 * DAY)}::timestamptz,
                               ${ends}::timestamptz, 'test'::text)`;
    return row!.id;
  };

  /** P-1083: the member's locale, and a profile in `timeZone` when one is given. */
  const localise = async (user: string, locale: string, timeZone?: string) => {
    await owner`UPDATE users SET locale = ${locale} WHERE id = ${user}::uuid`;
    if (timeZone) {
      await worker.sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
        VALUES (${user}, 'Billing', DATE '1995-01-01', 'woman', 'men', 'long_term', ${timeZone})`;
    }
  };

  const sent = async (user: string, template: string) =>
    (
      await owner<{ key: string; params: Record<string, unknown> }[]>`
        SELECT DISTINCT ON (regexp_replace(dedupe_key, ':[a-z_]+$', ''))
               regexp_replace(dedupe_key, ':[a-z_]+$', '') AS key, params
          FROM notifications
         WHERE user_id = ${user}::uuid AND template_code = ${template}
         ORDER BY regexp_replace(dedupe_key, ':[a-z_]+$', ''), created_at`
    ).map((r) => ({ ...r }));
  const subState = async (id: string) => {
    const [s] = await owner<{ status: string; lapsed: boolean }[]>`
      SELECT status::text AS status, lapsed_at IS NOT NULL AS lapsed FROM subscriptions
       WHERE id = ${id}::uuid`;
    const history = await owner<{ event: string }[]>`
      SELECT event::text AS event FROM subscription_events
       WHERE subscription_id = ${id}::uuid ORDER BY id`;
    const live = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM entitlement_grants
       WHERE source_id = ${id}::uuid AND revoked_at IS NULL`;
    return { ...s!, history: history.map((h) => h.event), liveGrants: live[0]!.n };
  };
  const planOf = async (user: string) =>
    (
      await owner<{ plan: string }[]>`SELECT plan::text AS plan FROM users WHERE id = ${user}::uuid`
    )[0]!.plan;

  describe('billing.grace (rule 9)', () => {
    const graceRun = (users: string[], at: Date, notified: string[] = [], lapses: string[] = []) =>
      runBillingGrace(
        {
          database: worker,
          logger,
          now: () => at,
          notify: (m) => (notified.push(m), Promise.resolve()),
          afterLapse: (m) => (lapses.push(m), Promise.resolve()),
        },
        { onlyUsers: users },
      );

    test('rule 9: N15 on days 1, 4 and 6, once each; nothing on the days between', async () => {
      const user = await member();
      // Grace began at T0 and lasts billing.grace_days (7): it ends at T0 + 7 days.
      await subscription(user, { status: 'grace', graceEnds: new Date(T0.getTime() + 7 * DAY) });
      const at = (days: number, hours = 1) => new Date(T0.getTime() + days * DAY + hours * HOUR);
      expect((await graceRun([user], at(0))).reminded).toBe(1); // day 1
      expect((await graceRun([user], at(0, 5))).reminded).toBe(0); // day 1 again
      expect((await graceRun([user], at(2))).reminded).toBe(0); // day 3
      expect((await graceRun([user], at(3))).reminded).toBe(1); // day 4
      expect((await graceRun([user], at(5))).reminded).toBe(1); // day 6
      expect((await graceRun([user], at(6))).reminded).toBe(0); // day 7
      const n15 = await sent(user, 'N15');
      expect(n15.map((n) => n.key.split(':').at(-1))).toEqual(['1', '4', '6']);
      expect(n15[0]!.params).toEqual({
        plan: 'Premium',
        days: 7,
        date: mediumDate(T0),
        until: mediumDate(new Date(T0.getTime() + 7 * DAY)),
      });
    });

    test('day 8: a web plan lapses, its grant is revoked, the role recomputed, N17 once', async () => {
      const user = await member();
      const id = await subscription(user, {
        status: 'grace',
        graceEnds: new Date(T0.getTime() + 7 * DAY),
      });
      expect(await planOf(user)).toBe('premium');
      const notified: string[] = [];
      const lapses: string[] = [];
      const day8 = new Date(T0.getTime() + 7 * DAY + HOUR);
      expect(await graceRun([user], day8, notified, lapses)).toEqual({
        reminded: 0,
        lapsed: 1,
        onHold: 0,
        held: 0,
      });
      expect(await subState(id)).toEqual({
        status: 'lapsed',
        lapsed: true,
        history: ['lapsed'],
        liveGrants: 0,
      });
      expect(await planOf(user)).toBe('free');
      expect((await sent(user, 'N17')).map((n) => n.params)).toEqual([{ plan: 'Premium' }]);
      expect(notified).toEqual([user]);
      expect(lapses).toEqual([user]);
      // A second run changes nothing and sends nothing.
      expect(await graceRun([user], new Date(day8.getTime() + HOUR))).toEqual({
        reminded: 0,
        lapsed: 0,
        onHold: 0,
        held: 0,
      });
      expect(await sent(user, 'N17')).toHaveLength(1);
    });

    test('day 8: a store plan goes on hold, not lapsed; access ends all the same', async () => {
      const user = await member();
      const id = await subscription(user, {
        provider: 'app_store',
        status: 'grace',
        graceEnds: new Date(T0.getTime() + 7 * DAY),
      });
      const day8 = new Date(T0.getTime() + 7 * DAY + HOUR);
      expect(await graceRun([user], day8)).toMatchObject({ lapsed: 0, onHold: 1 });
      expect(await subState(id)).toEqual({
        status: 'on_hold',
        lapsed: false,
        history: ['on_hold'],
        liveGrants: 0,
      });
      expect(await planOf(user)).toBe('free');
    });

    test('day 8: a live trial grant is revoked as well', async () => {
      const user = await member();
      // A trial whose first charge failed: the grant is the trial's, kept through grace.
      const id = await subscription(user, {
        status: 'grace',
        graceEnds: new Date(T0.getTime() + 7 * DAY),
        trialEnd: new Date(T0.getTime() - HOUR),
      });
      const [grant] = await owner<{ source: string }[]>`
        SELECT source::text AS source FROM entitlement_grants
         WHERE source_id = ${id}::uuid AND revoked_at IS NULL`;
      expect(grant!.source).toBe('trial');
      await graceRun([user], new Date(T0.getTime() + 7 * DAY + HOUR));
      expect(await subState(id)).toMatchObject({ status: 'lapsed', liveGrants: 0 });
      expect(await planOf(user)).toBe('free');
    });

    test('an erased member: access ends, nothing is sent', async () => {
      const user = await member();
      const id = await subscription(user, {
        status: 'grace',
        graceEnds: new Date(T0.getTime() + 7 * DAY),
      });
      await owner`UPDATE users SET deleted_at = now() WHERE id = ${user}::uuid`;
      await graceRun([user], new Date(T0.getTime() + HOUR));
      await graceRun([user], new Date(T0.getTime() + 7 * DAY + HOUR));
      expect((await subState(id)).status).toBe('lapsed');
      expect(await sent(user, 'N15')).toEqual([]);
      expect(await sent(user, 'N17')).toEqual([]);
    });

    test('a page smaller than the members in grace still reaches every one', async () => {
      setGraceBatchForTest(2);
      try {
        const users = [await member(), await member(), await member()];
        for (const u of users) {
          await subscription(u, { status: 'grace', graceEnds: new Date(T0.getTime() + 7 * DAY) });
        }
        const day1 = new Date(T0.getTime() + HOUR);
        expect((await graceRun(users, day1)).reminded).toBe(3);
        const day8 = new Date(T0.getTime() + 7 * DAY + HOUR);
        expect((await graceRun(users, day8)).lapsed).toBe(3);
      } finally {
        setGraceBatchForTest(200);
      }
    });

    test('a run stopped before its batch leaves everything for the next run', async () => {
      const user = await member();
      const id = await subscription(user, {
        status: 'grace',
        graceEnds: new Date(T0.getTime() + 7 * DAY),
      });
      const day8 = new Date(T0.getTime() + 7 * DAY + HOUR);
      const stop = new AbortController();
      stop.abort();
      const stopped = await runBillingGrace(
        {
          database: worker,
          logger,
          now: () => day8,
          notify: () => Promise.resolve(),
          afterLapse: () => Promise.resolve(),
        },
        { onlyUsers: [user], signal: stop.signal },
      );
      expect(stopped).toEqual({ reminded: 0, lapsed: 0, onHold: 0, held: 0 });
      expect((await subState(id)).status).toBe('grace');
      expect(await graceRun([user], day8)).toMatchObject({ lapsed: 1 });
    });

    test('N15 and N17 in the member’s locale and zone: medium dates and the plan from plan.* (P-1083)', async () => {
      const fr = await member();
      const en = await member();
      await localise(fr, 'fr', 'America/New_York');
      // Grace from 03:00 UTC on 1 Mar to 03:00 UTC on 8 Mar 2027: in New York both are the evening
      // before; in Lagos (en, no profile) the same days as UTC.
      const graceEnds = new Date('2027-03-08T03:00:00Z');
      for (const u of [fr, en]) await subscription(u, { status: 'grace', graceEnds });
      const day1 = new Date('2027-03-01T04:00:00Z');
      expect((await graceRun([fr, en], day1)).reminded).toBe(2);
      expect((await sent(fr, 'N15')).map((n) => n.params)).toEqual([
        { plan: 'Premium', days: 7, date: '28 févr. 2027', until: '7 mars 2027' },
      ]);
      expect((await sent(en, 'N15')).map((n) => n.params)).toEqual([
        { plan: 'Premium', days: 7, date: '1 Mar 2027', until: '8 Mar 2027' },
      ]);
      expect((await graceRun([fr, en], new Date('2027-03-08T04:00:00Z'))).lapsed).toBe(2);
      expect((await sent(fr, 'N17')).map((n) => n.params)).toEqual([{ plan: 'Premium' }]);
    });
  });

  describe('billing.trial_reminder (rule 12)', () => {
    test('N16 once in the 24 hours before a store trial charges; not before, not twice', async () => {
      const user = await member();
      const trialEnd = new Date(T0.getTime() + 3 * DAY);
      await subscription(user, { provider: 'google_play', status: 'trialing', trialEnd });
      const at = (hoursBefore: number) => () => new Date(trialEnd.getTime() - hoursBefore * HOUR);
      expect(await runTrialReminders(worker, { onlyUsers: [user], now: at(25) })).toEqual({
        reminded: 0,
      });
      expect(await runTrialReminders(worker, { onlyUsers: [user], now: at(23) })).toEqual({
        reminded: 1,
      });
      expect(await runTrialReminders(worker, { onlyUsers: [user], now: at(2) })).toEqual({
        reminded: 0,
      });
      const n16 = await sent(user, 'N16');
      expect(n16.map((n) => n.params)).toEqual([
        { plan: 'Premium', amount: '$2.50', date: mediumDate(trialEnd), store: 'Google Play' },
      ]);
    });

    test('N16 in the member’s locale and zone: a medium date, the brand price, the store from billing.store.* (P-1083)', async () => {
      const fr = await member();
      const en = await member();
      await localise(fr, 'fr', 'Europe/London');
      // 23:30 UTC on 10 Jan is the 10th in London and already the 11th in Lagos (en, no profile).
      const trialEnd = new Date('2027-01-10T23:30:00Z');
      await subscription(fr, { provider: 'google_play', status: 'trialing', trialEnd });
      await subscription(en, { provider: 'app_store', status: 'trialing', trialEnd });
      expect(
        await runTrialReminders(worker, {
          onlyUsers: [fr, en],
          now: () => new Date(trialEnd.getTime() - 2 * HOUR),
        }),
      ).toEqual({ reminded: 2 });
      // fr has no reviewed strings yet, so the plan and store names fall back to English.
      expect((await sent(fr, 'N16')).map((n) => n.params)).toEqual([
        { plan: 'Premium', amount: '$2.50', date: '10 janv. 2027', store: 'Google Play' },
      ]);
      expect((await sent(en, 'N16')).map((n) => n.params)).toEqual([
        { plan: 'Premium', amount: '$2.50', date: '11 Jan 2027', store: 'the App Store' },
      ]);
    });

    test('a web trial, an ended trial and an erased member get nothing', async () => {
      const web = await member();
      const erased = await member();
      const trialEnd = new Date(T0.getTime() + 3 * DAY);
      await subscription(web, { provider: 'flutterwave', status: 'trialing', trialEnd });
      await subscription(erased, { provider: 'app_store', status: 'trialing', trialEnd });
      await owner`UPDATE users SET deleted_at = now() WHERE id = ${erased}::uuid`;
      const before = () => new Date(trialEnd.getTime() - 2 * HOUR);
      const after = () => new Date(trialEnd.getTime() + HOUR);
      for (const now of [before, after]) {
        expect(await runTrialReminders(worker, { onlyUsers: [web, erased], now })).toEqual({
          reminded: 0,
        });
      }
    });
  });

  describe('webhooks.retry', () => {
    const NOW = new Date('2027-03-01T12:00:00Z');
    const alerts: JobFailure[] = [];
    const notifier: FailureNotifier = {
      jobFailed: (failure) => (alerts.push(failure), Promise.resolve({ notified: 1 })),
    };
    let n = 0;
    const failed = async (over: {
      attempts: number;
      lastAgoSeconds: number;
      permanent?: boolean;
      provider?: string;
      signed?: boolean;
    }) => {
      n += 1;
      const at = new Date(NOW.getTime() - over.lastAgoSeconds * 1000).toISOString();
      const log = [{ at, error: 'revenuecat_503', ...(over.permanent ? { permanent: true } : {}) }];
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                    status, attempts, attempt_log, received_at)
        VALUES (${over.provider ?? 'revenuecat'}, ${`wr-${crypto.randomUUID()}-${n}`}, 'RENEWAL',
                ${over.signed ?? true}, '{}'::jsonb, 'failed', ${over.attempts},
                ${JSON.stringify(log)}::text::jsonb, ${new Date(NOW.getTime() - DAY)})
        RETURNING id::text AS id`;
      events.push(row!.id);
      return row!.id;
    };
    const status = async (id: string) =>
      (
        await owner<{ s: string }[]>`SELECT status AS s FROM webhook_events WHERE id = ${id}::uuid`
      )[0]!.s;
    const run = (ids: string[]) =>
      retryFailedWebhooks({ database: worker, notifier }, { onlyEvents: ids, now: () => NOW });

    test('backoff doubles from 60 s: due events go back to received, others wait', async () => {
      const early1 = await failed({ attempts: 1, lastAgoSeconds: 59 });
      const due1 = await failed({ attempts: 1, lastAgoSeconds: 60 });
      const early3 = await failed({ attempts: 3, lastAgoSeconds: 239 });
      const due3 = await failed({ attempts: 3, lastAgoSeconds: 240 });
      expect(await run([early1, due1, early3, due3])).toEqual({
        requeued: 2,
        exhausted: 0,
        permanent: 0,
        refused: 0,
      });
      expect(await Promise.all([early1, due1, early3, due3].map(status))).toEqual([
        'failed',
        'received',
        'failed',
        'received',
      ]);
    });

    test('a permanent refusal is never retried; at the cap the event is alerted, left failed', async () => {
      alerts.length = 0;
      const refused = await failed({ attempts: 1, lastAgoSeconds: 3600, permanent: true });
      const capped = await failed({ attempts: 5, lastAgoSeconds: 36_000 });
      const nearCap = await failed({ attempts: 4, lastAgoSeconds: 36_000 });
      expect(await run([refused, capped, nearCap])).toEqual({
        requeued: 1,
        exhausted: 1,
        permanent: 1,
        refused: 1,
      });
      expect(await Promise.all([refused, capped, nearCap].map(status))).toEqual([
        'failed',
        'failed',
        'received',
      ]);
      // P-1038 (L7): the refusal is alerted as well, by the same notification.
      expect(alerts).toEqual([
        { job: 'webhooks.retry', jobId: capped, reason: 'retries_exhausted' },
        { job: 'webhooks.retry', jobId: refused, reason: 'permanent_refusal' },
      ]);
    });

    test('more than a batch of dead events never hides a retryable one behind them', async () => {
      alerts.length = 0;
      const dead = await owner<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                    status, attempts, attempt_log, received_at)
        SELECT 'revenuecat', ${`wrd-${crypto.randomUUID()}-`} || g, 'RENEWAL', true, '{}'::jsonb,
               'failed', CASE WHEN g % 2 = 0 THEN 1 ELSE 5 END,
               jsonb_build_array(jsonb_build_object('at', ${new Date(NOW.getTime() - DAY).toISOString()}::text,
                 'error', 'x', 'permanent', g % 2 = 0)),
               ${new Date(NOW.getTime() - 2 * DAY)}::timestamptz + make_interval(secs => g)
          FROM generate_series(1, ${2 * RETRY_BATCH + 2}) AS g
        RETURNING id::text AS id`;
      events.push(...dead.map((d) => d.id));
      const live = await failed({ attempts: 1, lastAgoSeconds: 3600 });
      const outcome = await run([...dead.map((d) => d.id), live]);
      expect(outcome.requeued).toBe(1);
      expect(outcome.permanent).toBe(RETRY_BATCH + 1);
      expect(outcome.exhausted).toBe(RETRY_BATCH);
      expect(await status(live)).toBe('received');
    });

    test('with a jobs.read admin, an exhausted event is alerted once and not looked at again', async () => {
      const admin = crypto.randomUUID();
      const role = crypto.randomUUID();
      await owner`INSERT INTO admin_roles (id, key, name, description)
                  VALUES (${role}, ${`t_jobs_${admin.slice(0, 8).replace(/[^a-z]/g, 'x')}`}, 'Test jobs',
                          'webhooks.retry test')`;
      await owner`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role}, 'jobs.read')`;
      await owner`
        INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
        VALUES (${admin}, ${`wr-${admin}@example.test`}, 'Synthetic Ops', 'Ops', 'active',
                'synthetic-not-a-real-hash')`;
      await owner`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
                  VALUES (${admin}, ${role}, 'global')`;
      try {
        const capped = await failed({ attempts: 5, lastAgoSeconds: 36_000 });
        const real = postgresFailureNotifier(worker);
        const go = () =>
          retryFailedWebhooks(
            { database: worker, notifier: real },
            { onlyEvents: [capped], now: () => NOW },
          );
        expect(await go()).toMatchObject({ exhausted: 1 });
        expect(await go()).toMatchObject({ exhausted: 0 });
        const [alert] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM admin_notifications
           WHERE admin_id = ${admin} AND dedupe_key = ${`job.failed:webhooks.retry:${capped}`}`;
        expect(alert!.n).toBe(1);
      } finally {
        await owner`DELETE FROM admin_notifications WHERE admin_id = ${admin}`;
        await owner`DELETE FROM admin_user_roles WHERE admin_id = ${admin}`;
        await owner`DELETE FROM admin_users WHERE id = ${admin}`;
        await owner`DELETE FROM admin_role_permissions WHERE role_id = ${role}`;
        await owner`DELETE FROM admin_roles WHERE id = ${role}`;
      }
    });

    test('unsigned events and other providers are never touched', async () => {
      const unsigned = await failed({ attempts: 1, lastAgoSeconds: 3600, signed: false });
      const termii = await failed({ attempts: 1, lastAgoSeconds: 3600, provider: 'termii' });
      const flutterwave = await failed({
        attempts: 1,
        lastAgoSeconds: 3600,
        provider: 'flutterwave',
      });
      expect(await run([unsigned, termii, flutterwave])).toMatchObject({ requeued: 1 });
      expect(await Promise.all([unsigned, termii, flutterwave].map(status))).toEqual([
        'failed',
        'failed',
        'received',
      ]);
    });

    test('P-1038 L3: failed Resend and Twilio events are retried with the same backoff and cap', async () => {
      alerts.length = 0;
      const resendDue = await failed({ attempts: 1, lastAgoSeconds: 60, provider: 'resend' });
      const resendEarly = await failed({ attempts: 1, lastAgoSeconds: 59, provider: 'resend' });
      const twilioDue = await failed({ attempts: 2, lastAgoSeconds: 120, provider: 'twilio' });
      const twilioCapped = await failed({
        attempts: 5,
        lastAgoSeconds: 36_000,
        provider: 'twilio',
      });
      const unsignedTwilio = await failed({
        attempts: 1,
        lastAgoSeconds: 3600,
        provider: 'twilio',
        signed: false,
      });
      const ids = [resendDue, resendEarly, twilioDue, twilioCapped, unsignedTwilio];
      expect(await run(ids)).toEqual({ requeued: 2, exhausted: 1, permanent: 0, refused: 0 });
      expect(await Promise.all(ids.map(status))).toEqual([
        'received',
        'failed',
        'received',
        'failed',
        'failed',
      ]);
      expect(alerts).toEqual([
        { job: 'webhooks.retry', jobId: twilioCapped, reason: 'retries_exhausted' },
      ]);
    });

    test('P-1038 L7: with a jobs.read admin, a permanent refusal is alerted once and not again', async () => {
      const admin = crypto.randomUUID();
      const role = crypto.randomUUID();
      await owner`INSERT INTO admin_roles (id, key, name, description)
                  VALUES (${role}, ${`t_jobs_${admin.slice(0, 8).replace(/[^a-z]/g, 'x')}`}, 'Test jobs',
                          'webhooks.retry test')`;
      await owner`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role}, 'jobs.read')`;
      await owner`
        INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
        VALUES (${admin}, ${`wr-${admin}@example.test`}, 'Synthetic Ops', 'Ops', 'active',
                'synthetic-not-a-real-hash')`;
      await owner`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
                  VALUES (${admin}, ${role}, 'global')`;
      try {
        const refused = await failed({ attempts: 1, lastAgoSeconds: 3600, permanent: true });
        const real = postgresFailureNotifier(worker);
        const go = () =>
          retryFailedWebhooks(
            { database: worker, notifier: real },
            { onlyEvents: [refused], now: () => NOW },
          );
        expect(await go()).toMatchObject({ requeued: 0, permanent: 1, refused: 1 });
        expect(await go()).toMatchObject({ requeued: 0, permanent: 1, refused: 0 });
        expect(await status(refused)).toBe('failed');
        const [alert] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM admin_notifications
           WHERE admin_id = ${admin} AND dedupe_key = ${`job.failed:webhooks.retry:${refused}`}`;
        expect(alert!.n).toBe(1);
      } finally {
        await owner`DELETE FROM admin_notifications WHERE admin_id = ${admin}`;
        await owner`DELETE FROM admin_user_roles WHERE admin_id = ${admin}`;
        await owner`DELETE FROM admin_users WHERE id = ${admin}`;
        await owner`DELETE FROM admin_role_permissions WHERE role_id = ${role}`;
        await owner`DELETE FROM admin_roles WHERE id = ${role}`;
      }
    });

    test('the settings are read from remote_config, within their bounds', async () => {
      const id = await failed({ attempts: 1, lastAgoSeconds: 90 });
      await owner`UPDATE remote_config SET value = '120' WHERE key = 'webhooks.retry_backoff_seconds'`;
      try {
        expect(await run([id])).toMatchObject({ requeued: 0 });
        await owner`UPDATE remote_config SET value = '5' WHERE key = 'webhooks.retry_backoff_seconds'`;
        await expect(run([id])).rejects.toThrow(/10 to 3600/);
      } finally {
        await owner`UPDATE remote_config SET value = '60' WHERE key = 'webhooks.retry_backoff_seconds'`;
      }
      expect(await run([id])).toMatchObject({ requeued: 1 });
    });
  });
  describe('the jobs, on the real clock', () => {
    test('billing.grace: an ended grace lapses; the run opens and closes its Redis; the lapse port runs', async () => {
      const user = await member();
      const id = await subscription(user, {
        status: 'grace',
        graceEnds: new Date(Date.now() - HOUR),
      });
      const closed: string[] = [];
      const lapses: string[] = [];
      const job = createBillingGrace({
        redis: () => ({
          del: () => Promise.resolve(0),
          publish: () => Promise.resolve(0),
          close: () => void closed.push('closed'),
        }),
        afterLapse: (m) => (lapses.push(m), Promise.resolve()),
      });
      await job.handle({}, { database: worker, logger });
      expect((await subState(id)).status).toBe('lapsed');
      expect(closed).toEqual(['closed']);
      expect(lapses).toContain(user);
      // Without REDIS_URL and without a lapse port wired (GAP-MOD10-66), a run still completes.
      await createBillingGrace({ redis: () => null }).handle({}, { database: worker, logger });
    });

    test('billing.trial_reminder: a trial ending within 24 hours of now is reminded', async () => {
      const user = await member();
      await subscription(user, {
        provider: 'app_store',
        status: 'trialing',
        trialEnd: new Date(Date.now() + 23 * HOUR),
      });
      // This member's trial only (P-1462): another suite's trial, ending sooner, is never reminded.
      await createBillingTrialReminder({ onlyUsers: [user] }).handle(
        {},
        { database: worker, logger },
      );
      expect((await sent(user, 'N16')).map((n) => n.params.store)).toEqual(['the App Store']);
    });

    test('webhooks.retry: a due billing event goes back to received', async () => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                    status, attempts, attempt_log)
        VALUES ('revenuecat', ${`wrj-${crypto.randomUUID()}`}, 'RENEWAL', true, '{}'::jsonb,
                'failed', 1,
                ${JSON.stringify([{ at: new Date(Date.now() - 3600_000).toISOString(), error: 'x' }])}::text::jsonb)
        RETURNING id::text AS id`;
      events.push(row!.id);
      // This event only (P-1462): the job's pass of 100 could fill with other suites' events.
      await createWebhooksRetry({ onlyEvents: [row!.id] }).handle({}, { database: worker, logger });
      const [after] = await owner<{ s: string }[]>`
        SELECT status AS s FROM webhook_events WHERE id = ${row!.id}::uuid`;
      expect(after!.s).toBe('received');
    });
  });
});
