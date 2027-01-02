import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import {
  acquireSharedTablesLock,
  TEST_ADMIN_AREA_PREFIX,
  type TestTemplateCode,
  withSharedTablesLock,
} from '@1minitman/db/test-support';
import { createRecordingSenders } from '@1minitman/messaging';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import postgres from 'postgres';
import {
  BROADCAST_CANCELLED,
  fanOutBroadcasts,
  fanOutNext,
  nextSlot,
  refreshStats,
  settleBroadcasts,
  STATS_STATUSES,
} from '../notifications/broadcasts';
import { sql } from 'drizzle-orm';
import { deliverOne, type DeliveryDeps, type RunTx } from '../notifications/deliver';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createNotificationsDeliver } from './notifications-deliver';

// The broadcast fan-out of notifications.deliver (MOD-11-API-05b, TRX-167; GAP-MOD11-49 to -55)
// as app_worker. Broadcasts of this file are due since 2000, so they are the oldest due whatever
// else the database holds. Audiences are a country (AQ, BV, TF) and this run's own city, so no other
// suite's member matches, whatever it leaves behind (P-0495: the fan-out takes audience members in
// id order before it checks them, so older leftovers in a shared country filled the first batch).
// Every count is of this file's own members. Every address is synthetic.

describe('nextSlot (GAP-MOD11-51)', () => {
  const at = new Date('2026-12-10T10:00:00Z');
  test('a batch fills the minute it starts in, then the next ones, never past the ceiling', () => {
    expect(nextSlot(at, 0, 3, 0)).toEqual({ slot: at, used: 0 });
    expect(nextSlot(at, 0, 3, 2)).toEqual({ slot: at, used: 2 });
    expect(nextSlot(at, 2, 3, 1)).toEqual({ slot: at, used: 3 });
    expect(nextSlot(at, 2, 3, 2)).toEqual({ slot: new Date('2026-12-10T10:01:00Z'), used: 1 });
    expect(nextSlot(at, 0, 3, 7)).toEqual({ slot: new Date('2026-12-10T10:02:00Z'), used: 1 });
  });
});

const ready = databaseTestsReady && Boolean(migrationUrl);

/** `broadcast_campaigns.stats` as the fan-out writes it (GAP-MOD11-52). */
interface Stats {
  fan_out: { rows: number; done_at?: string };
  by_channel: Record<string, Record<string, Record<string, number>>>;
  updated_at: string;
}
const TEMPLATE: TestTemplateCode = 'N89';

describe.skipIf(!ready)('broadcast fan-out', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const broadcasts: string[] = [];
  /** This run's own city: every member lives in it and every audience names it. */
  let cityId = 0;
  let approvalId = '';
  let adminId = '';
  let savedRate: unknown = null;
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(7)));
  const inTx: RunTx = (fn) => withWorkerTx(worker, fn);

  const setRate = (rate: number) =>
    owner`UPDATE remote_config SET value = ${owner.json(rate)}
           WHERE key = 'notifications.broadcast_rate_per_minute'`;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    owner = postgres(migrationUrl ?? '', { max: 2, onnotice: () => {} });
    const [rate] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'notifications.broadcast_rate_per_minute'`;
    savedRate = rate?.value ?? null;
    const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`fanout.${run}@example.test`}, 'Fan Out', 'Fanout', 'active', 'not-a-real-hash')
      RETURNING id`;
    adminId = admin!.id;
    const [approval] = await owner<{ id: string }[]>`
      INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
      VALUES ('notifications.broadcast', 'broadcast.schedule', 'broadcast_campaigns',
              'fan-out test', ${adminId})
      RETURNING id`;
    approvalId = approval!.id;
    const [city] = await owner<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, admin_area, centroid, timezone)
      VALUES ('NG', ${`Fanout ${run}`}, ${`Fanout ${run}`}, ${`${TEST_ADMIN_AREA_PREFIX}${run}`},
              ST_SetSRID(ST_MakePoint(${3 + Math.random()}, ${-(40 + Math.random() * 5)}), 4326)::geography,
              'Africa/Lagos')
      RETURNING id`;
    cityId = city!.id;
    await owner`
      INSERT INTO notification_templates
        (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, throttle_rule)
      VALUES (${TEMPLATE}, 'likes', '{in_app,email}'::notif_channel_t[], 'synthetic test template',
              'test.fanout.title', 'test.fanout.body', 'D7-Likes', 'none')
      ON CONFLICT (code) DO NOTHING`;
  });

  // Delivery takes the oldest due row in the whole table, so these tests also take rows other
  // suites queued (the API's invite mail, whose sealed token delivery strips). Each test holds the
  // shared lock, which the API tests that read their queued rows take too.
  let releaseLock: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    releaseLock = await acquireSharedTablesLock(workerUrl);
  }, 120_000);

  afterEach(async () => {
    await releaseLock?.();
    releaseLock = undefined;
    if (broadcasts.length > 0) {
      // P-1416: a broadcast's inbox rows name it (no action on delete), so they go first.
      await owner`DELETE FROM inbox_items WHERE broadcast_id IN ${owner(broadcasts)}`;
      await owner`DELETE FROM notifications WHERE broadcast_id IN ${owner(broadcasts)}`;
      await owner`DELETE FROM broadcast_campaigns WHERE id IN ${owner(broadcasts)}`;
    }
    broadcasts.length = 0;
    if (users.length > 0) {
      await owner`DELETE FROM notifications WHERE user_id IN ${owner(users)}`;
      await owner`DELETE FROM inbox_items WHERE user_id IN ${owner(users)}`;
      await owner`DELETE FROM email_suppressions WHERE email LIKE ${`%.${run}@example.test`}`;
      // Clean-up only: `consent_records` is append-only (as in member-setup.integration.test.ts).
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id IN ${tx(users)}`;
      });
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      const ids = [...users];
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`,
        workerUrl,
      );
    }
    users.length = 0;
    if (savedRate !== null) {
      await owner`UPDATE remote_config SET value = ${owner.json(savedRate as never)}
                   WHERE key = 'notifications.broadcast_rate_per_minute'`;
    }
  });

  afterAll(async () => {
    await owner`DELETE FROM notification_templates WHERE code = ${TEMPLATE}`;
    await owner`DELETE FROM cities WHERE id = ${cityId}`;
    await owner`DELETE FROM admin_approvals WHERE id = ${approvalId}`;
    await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
    await Promise.all([owner.end(), worker.close()]);
  });

  let n = 0;
  /** A member of `country`; active, verified, with a push token and e-mail switched on. */
  const member = async (
    country: string,
    options: {
      status?: string;
      verified?: boolean;
      locale?: string;
      email?: boolean;
      /** false: no token; 'denied': its only active token has OS permission denied. */
      push?: boolean | 'denied';
      consent?: 'granted' | 'withdrawn';
      suppressed?: string;
    } = {},
  ) => {
    const email = `m${++n}.${run}@example.test`;
    const status = options.status ?? 'active';
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, email_verified_at, country, locale,
                         deletion_scheduled_for)
      VALUES (${email}, 'Test', ${status}::account_status_t,
              ${options.verified === false ? null : new Date()}, ${country},
              ${options.locale ?? 'en'}::app_locale,
              ${status === 'deletion_pending' ? new Date(Date.now() + 86_400_000) : null})
      RETURNING id`;
    const id = user!.id;
    users.push(id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id)
      VALUES (${id}, ${`Fan${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term', ${cityId})`;
    await owner`
      INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
      VALUES (${id}, 'likes', 'email', ${options.email ?? true}),
             (${id}, 'news', 'email', ${options.email ?? true})`;
    if (options.push !== false) {
      await owner`
        INSERT INTO push_tokens (user_id, token, platform, os_permission)
        VALUES (${id}, ${`token-${id}`}, 'ios',
                ${options.push === 'denied' ? 'denied' : 'granted'})`;
    }
    if (options.consent) {
      await owner`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}, 'marketing', ${options.consent}::consent_action_t, '1', 'TEST')`;
    }
    if (options.suppressed) {
      await owner`INSERT INTO email_suppressions (email, reason) VALUES (${email}, ${options.suppressed})`;
    }
    return id;
  };

  const content = (channels: string[]) =>
    Object.fromEntries(
      channels.map((channel) => [
        channel,
        channel === 'email'
          ? {
              en: { subject: 'Hello', body: 'In English' },
              fr: { subject: 'Bonjour', body: 'En français' },
            }
          : channel === 'in_app'
            ? {
                en: { title: 'Hello', body: 'In English' },
                fr: { title: 'Bonjour', body: 'En français' },
              }
            : { en: { title: 'Hello', body: 'In English' } },
      ]),
    );

  /** A broadcast a second admin approved, due since 2000. */
  const broadcast = async (options: {
    country: string;
    channels: string[];
    category?: string;
    template?: boolean;
    /** The approved send time; due since 2000 unless given. */
    at?: string;
  }) => {
    const template = options.template === true;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO broadcast_campaigns
        (name, category_key, channels, audience, template_code, content, deep_link,
         scheduled_for, status, approval_id, created_by)
      VALUES ('fan-out test', ${options.category ?? 'likes'},
              ${owner.array(options.channels)}::notif_channel_t[],
              ${owner.json({ countries: [options.country], city_ids: [cityId] })},
              ${template ? TEMPLATE : null},
              ${template ? null : owner.json(content(options.channels) as never)},
              'D7-Likes', ${options.at ?? '2000-01-01T00:00:00Z'}::timestamptz, 'scheduled',
              ${approvalId}, ${adminId})
      RETURNING id`;
    broadcasts.push(row!.id);
    return row!.id;
  };

  const rowsOf = async (id: string) => [
    ...(await owner<
      {
        user_id: string;
        channel: string;
        locale: string;
        dedupe_key: string;
        template_code: string | null;
        status: string;
        error: string | null;
        minute: string;
      }[]
    >`SELECT user_id, channel::text AS channel, locale::text AS locale, dedupe_key,
               template_code, status::text AS status, error,
               date_trunc('minute', scheduled_for)::text AS minute
          FROM notifications WHERE broadcast_id = ${id} ORDER BY user_id, channel`),
  ];

  const campaign = async (id: string) => {
    const [row] = await owner<
      { status: string; sent_at: Date | null; stats: Stats }[]
    >`SELECT status, sent_at, stats FROM broadcast_campaigns WHERE id = ${id}`;
    return row!;
  };

  /** Every live broadcast but `id`, other suites' too: a fan-out must not take theirs. */
  const othersThan = async (id: string) =>
    (
      await owner<{ id: string }[]>`
        SELECT id FROM broadcast_campaigns WHERE id <> ${id}
           AND status IN ('scheduled', 'sending')`
    ).map((row) => row.id);

  /** Every batch of `id` (others skipped), until its fan-out is done. */
  const fanOut = async (id: string, batch = 1000) => {
    for (let turn = 0; turn < 50; turn += 1) {
      const skip = await othersThan(id);
      const mine = await inTx((tx) => fanOutNext(tx, skip, batch));
      if (!mine || (mine.kind === 'batch' && mine.done)) return mine;
    }
    throw new Error('fan-out did not finish');
  };

  test('rule 16: one row per active, reachable member and channel; nobody else is written', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['push', 'email', 'in_app'] });
    const ok = await member('AQ', { locale: 'fr' });
    const noPush = await member('AQ', { push: false });
    const emailOff = await member('AQ', { email: false });
    const unverified = await member('AQ', { verified: false });
    const bounced = await member('AQ', { suppressed: 'hard_bounce' });
    const notActive = await Promise.all(
      ['onboarding', 'restricted', 'suspended', 'banned', 'deletion_pending'].map((status) =>
        member('AQ', { status }),
      ),
    );
    const elsewhere = await member('BV');
    // At the daily cap (1): another broadcast reached this member within 24 hours.
    const capped = await member('AQ');
    const earlier = await broadcast({ country: 'TF', channels: ['in_app'] });
    await owner`UPDATE broadcast_campaigns SET status = 'sent', sent_at = now() WHERE id = ${earlier}`;
    await owner`
      INSERT INTO notifications (user_id, broadcast_id, channel, locale, dedupe_key, status)
      VALUES (${capped}, ${earlier}, 'in_app', 'en', ${`broadcast:${earlier}:in_app`}, 'sent')`;

    const done = await fanOut(id);
    expect(done).toMatchObject({ kind: 'batch', id, done: true });
    const written = await rowsOf(id);
    const by = (user: string) =>
      written.filter((row) => row.user_id === user).map((r) => r.channel);
    expect(by(ok)).toEqual(['email', 'in_app', 'push']);
    expect(written.find((row) => row.user_id === ok)).toMatchObject({
      locale: 'fr',
      dedupe_key: `broadcast:${id}:email`,
      template_code: null,
      status: 'queued',
    });
    expect(by(noPush)).toEqual(['email', 'in_app']);
    expect(by(emailOff)).toEqual(['in_app', 'push']);
    expect(by(unverified)).toEqual(['in_app', 'push']);
    expect(by(bounced)).toEqual(['in_app', 'push']);
    for (const user of [...notActive, elsewhere, capped]) expect(by(user)).toEqual([]);

    const after = await campaign(id);
    expect(after.status).toBe('sending');
    expect(after.stats.fan_out).toMatchObject({ rows: 11 });
    expect(after.stats.fan_out.done_at).toBeString();
    expect(Object.keys(after.stats.by_channel.email?.en ?? {}).sort()).toEqual(
      [...STATS_STATUSES].sort(),
    );
    expect(after.stats.by_channel.email?.fr?.queued).toBe(1);
    expect(after.stats.updated_at).toBeString();
    // A done fan-out is not taken again. Every other live broadcast is skipped, other suites'
    // too; one created since the skip list was read may still be taken, so only this
    // broadcast's absence is asserted, and the check's transaction is rolled back so it never
    // writes another suite's batch (P-0294).
    const rollback = new Error('roll back the check');
    let again: Awaited<ReturnType<typeof fanOutNext>> = null;
    await inTx(async (tx) => {
      again = await fanOutNext(tx, await othersThan(id));
      throw rollback;
    }).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
    expect(again === null || (again as { id: string }).id !== id).toBe(true);
  });

  test('push: a member whose only active token has OS permission denied gets no push row', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['push', 'in_app'] });
    const denied = await member('AQ', { push: 'denied' });
    const granted = await member('AQ');
    await fanOut(id);
    const by = async (user: string) =>
      (await rowsOf(id)).filter((row) => row.user_id === user).map((row) => row.channel);
    expect(await by(denied)).toEqual(['in_app']);
    expect(await by(granted)).toEqual(['in_app', 'push']);
  });

  test('the approved send time: a broadcast scheduled later writes nothing until it is due', async () => {
    const id = await broadcast({
      country: 'AQ',
      channels: ['in_app'],
      at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await member('AQ');
    const others = (
      await owner<{ id: string }[]>`
        SELECT id FROM broadcast_campaigns WHERE id <> ${id}
           AND status IN ('scheduled', 'sending')`
    ).map((row) => row.id);
    expect(await inTx((tx) => fanOutNext(tx, others))).toBeNull();
    expect(await rowsOf(id)).toHaveLength(0);
    expect((await campaign(id)).status).toBe('scheduled');
    // Its time comes: now it is written.
    await owner`UPDATE broadcast_campaigns SET scheduled_for = now() - interval '1 second'
                 WHERE id = ${id}`;
    expect(await inTx((tx) => fanOutNext(tx, others))).toMatchObject({ kind: 'batch', id });
    expect(await rowsOf(id)).toHaveLength(1);
  });

  test('marketing (news): only members whose latest marketing consent is a grant', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['in_app'], category: 'news' });
    const granted = await member('AQ', { consent: 'granted' });
    const withdrawn = await member('AQ', { consent: 'withdrawn' });
    const never = await member('AQ');
    await fanOut(id);
    const written = (await rowsOf(id)).map((row) => row.user_id);
    expect(written).toContain(granted);
    expect(written).not.toContain(withdrawn);
    expect(written).not.toContain(never);
  });

  test('a resumed batch writes no duplicates (the job ran twice)', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['email', 'in_app'] });
    await member('AQ');
    await member('AQ');
    await fanOut(id, 1);
    const first = await rowsOf(id);
    expect(first).toHaveLength(4);
    // As if the cursor and the end were never written: the next run starts from the beginning.
    await owner`UPDATE broadcast_campaigns SET stats = stats - 'fan_out', status = 'scheduled'
                 WHERE id = ${id}`;
    await fanOut(id, 1);
    expect(await rowsOf(id)).toEqual(first);
    expect((await campaign(id)).stats.fan_out.rows).toBe(0);
  });

  test('cancel mid fan-out: the queued rows end suppressed and no more are written', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
    for (let i = 0; i < 5; i += 1) await member('AQ');
    const skip = async () =>
      (
        await owner<{ id: string }[]>`
          SELECT id FROM broadcast_campaigns WHERE id <> ${id}
             AND status IN ('scheduled', 'sending')`
      ).map((row) => row.id);
    const step = await inTx(async (tx) => fanOutNext(tx, await skip(), 2));
    expect(step).toMatchObject({ kind: 'batch', written: 2, done: false });
    // 05a's cancel.
    await owner`UPDATE broadcast_campaigns SET status = 'cancelled', cancelled_at = now()
                 WHERE id = ${id}`;
    expect(await inTx(async (tx) => fanOutNext(tx, await skip(), 2))).toBeNull();
    const settled = await inTx(settleBroadcasts);
    expect(settled.cancelled).toBeGreaterThanOrEqual(2);
    const rows = await rowsOf(id);
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({ status: 'suppressed', error: BROADCAST_CANCELLED });
    const after = await campaign(id);
    expect(after.status).toBe('cancelled');
    expect(after.stats.by_channel.in_app?.en?.suppressed).toBe(2);
  });

  test('a batch of only ineligible members writes nothing, and the fan-out carries on to the end', async () => {
    // P-0495: the fan-out takes audience members in id order and checks them afterwards, so a run
    // of inactive members at the front costs a batch, never the broadcast.
    const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
    for (let i = 0; i < 3; i += 1) await member('AQ', { status: 'suspended' });
    await member('AQ');
    await member('AQ');
    const skip = async () =>
      (
        await owner<{ id: string }[]>`
          SELECT id FROM broadcast_campaigns WHERE id <> ${id}
             AND status IN ('scheduled', 'sending')`
      ).map((row) => row.id);
    const steps = [];
    for (let i = 0; i < 3; i += 1)
      steps.push(await inTx(async (tx) => fanOutNext(tx, await skip(), 2)));
    expect(steps).toEqual([
      { kind: 'batch', id, members: 2, written: 0, done: false },
      { kind: 'batch', id, members: 2, written: 1, done: false },
      { kind: 'batch', id, members: 1, written: 1, done: true },
    ]);
    expect(await rowsOf(id)).toHaveLength(2);
    expect(await inTx(async (tx) => fanOutNext(tx, await skip(), 2))).toBeNull();
  });

  test('rate ceiling: no minute holds more than the ceiling across two concurrent broadcasts', async () => {
    await setRate(3);
    const first = await broadcast({ country: 'AQ', channels: ['in_app'] });
    const second = await broadcast({ country: 'BV', channels: ['in_app'] });
    for (let i = 0; i < 5; i += 1) await member('AQ');
    for (let i = 0; i < 5; i += 1) await member('BV');
    const others = (
      await owner<{ id: string }[]>`
        SELECT id FROM broadcast_campaigns WHERE id NOT IN (${first}, ${second})
           AND status IN ('scheduled', 'sending')`
    ).map((row) => row.id);
    // Batches of both at once, on two connections: the fan-out lock puts them in turn.
    for (let turn = 0; turn < 4; turn += 1) {
      await Promise.all([
        inTx((tx) => fanOutNext(tx, [...others, second], 2)),
        inTx((tx) => fanOutNext(tx, [...others, first], 2)),
      ]);
    }
    const rows = [...(await rowsOf(first)), ...(await rowsOf(second))];
    expect(rows).toHaveLength(10);
    const perMinute = new Map<string, number>();
    for (const row of rows) perMinute.set(row.minute, (perMinute.get(row.minute) ?? 0) + 1);
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(3);
    expect(perMinute.size).toBeGreaterThanOrEqual(4);
  });

  describe('delivery of broadcast rows', () => {
    const deps = () => {
      const recording = createRecordingSenders();
      return {
        emails: recording.emails,
        deps: <DeliveryDeps>{
          sender: recording.email,
          smsSenders: {},
          smsVendor: () => Promise.resolve(null),
          cipher,
          siteUrl: 'https://www.example.test',
        },
      };
    };
    /** The mail sent to this file's members. */
    const ours = (emails: { to: string; subject: string; text: string }[]) =>
      emails.filter((e) => e.to.endsWith(`.${run}@example.test`));
    /**
     * Makes the broadcast's rows due, then delivers until each has been taken once. Only its rows
     * are claimed (P-1459): rows other suites have due are never taken in their place.
     */
    const deliverAll = async (id: string, d: DeliveryDeps) => {
      const rows = await owner<{ id: string }[]>`
        UPDATE notifications SET scheduled_for = '2000-01-01T00:00:01Z'
         WHERE broadcast_id = ${id} AND status = 'queued' RETURNING id`;
      const own = { ...d, onlyNotificationIds: rows.map((r) => r.id) };
      const skip: string[] = [];
      const seen = [];
      for (let turn = 0; turn < 20; turn += 1) {
        const delivered = await deliverOne(inTx, own, skip);
        if (!delivered) break;
        skip.push(delivered.id);
        if (delivered.templateCode === `broadcast:${id}` || delivered.templateCode === TEMPLATE) {
          seen.push(delivered);
        }
      }
      return seen;
    };

    // P-1416 (TRX-1191, migration 0377; GAP-MOD11-53): in-app content is an inbox row holding the
    // copy sent, as e-mail is sent as written (GAP-MOD11-54).
    test('content: e-mail and in-app as written in the member locale, else English; then the broadcast is sent', async () => {
      const id = await broadcast({ country: 'AQ', channels: ['email', 'in_app'] });
      const fr = await member('AQ', { locale: 'fr', push: false });
      const pcm = await member('AQ', { locale: 'pcm', push: false });
      await fanOut(id);
      const { emails, deps: d } = deps();
      const seen = await deliverAll(id, d);
      expect(
        ours(emails)
          .map((e) => e.subject)
          .sort(),
      ).toEqual(['Bonjour', 'Hello']);
      expect(ours(emails).find((e) => e.subject === 'Bonjour')?.text).toBe('En français');
      expect(seen.filter((s) => s.outcome.kind !== 'sent')).toEqual([]);
      const inbox = await owner<
        {
          user_id: string;
          template_code: string | null;
          broadcast_id: string;
          params: unknown;
          deep_link: string;
          group_key: string | null;
          actor_user_id: string | null;
        }[]
      >`SELECT user_id::text AS user_id, template_code, broadcast_id::text AS broadcast_id, params,
               deep_link, group_key, actor_user_id::text AS actor_user_id
          FROM inbox_items WHERE user_id IN ${owner([fr, pcm])} ORDER BY user_id`;
      const common = {
        template_code: null,
        broadcast_id: id,
        deep_link: 'D7-Likes',
        group_key: null,
        actor_user_id: null,
      };
      expect(Object.fromEntries(inbox.map(({ user_id, ...row }) => [user_id, row]))).toEqual({
        [fr]: { ...common, params: { title: 'Bonjour', body: 'En français' } },
        // No Pidgin copy: English.
        [pcm]: { ...common, params: { title: 'Hello', body: 'In English' } },
      });
      // P-1420 (rule 14's mark): the French member got French; the pidgin speaker got the English
      // fallback, marked `en`, on e-mail and in the inbox alike (P-1416 delivers in-app content).
      const marks = (await inTx((tx) =>
        tx.execute(sql`
          SELECT channel::text AS channel, locale::text AS locale, copy_locale::text AS copy_locale
            FROM notifications WHERE broadcast_id = ${id}::uuid ORDER BY channel, locale`),
      )) as unknown as { channel: string; locale: string; copy_locale: string | null }[];
      expect(marks.map((row) => ({ ...row }))).toEqual([
        { channel: 'email', locale: 'fr', copy_locale: 'fr' },
        { channel: 'email', locale: 'pcm', copy_locale: 'en' },
        { channel: 'in_app', locale: 'fr', copy_locale: 'fr' },
        { channel: 'in_app', locale: 'pcm', copy_locale: 'en' },
      ]);
      // Every row is done, so the broadcast is sent (GAP-MOD11-49).
      await inTx(settleBroadcasts);
      expect((await campaign(id)).status).toBe('sent');
    });

    test('P-1416: in-app content with no copy in the member locale or English waits (copy_missing); a deep link that is not a screen code is left empty', async () => {
      const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
      await owner`UPDATE broadcast_campaigns
                     SET content = ${owner.json({ in_app: { fr: { title: 'Bonjour', body: 'Texte' } } } as never)},
                         deep_link = 'https://example.test/promo'
                   WHERE id = ${id}`;
      const fr = await member('AQ', { locale: 'fr', push: false });
      const en = await member('AQ', { locale: 'en', push: false });
      await fanOut(id);
      const seen = await deliverAll(id, deps().deps);
      expect(seen.map((s) => s.outcome).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
        { kind: 'sent' },
        { kind: 'waiting', reason: 'copy_missing' },
      ]);
      const inbox = await owner<{ user_id: string; deep_link: string }[]>`
        SELECT user_id::text AS user_id, deep_link FROM inbox_items
         WHERE user_id IN ${owner([fr, en])}`;
      expect([...inbox]).toEqual([{ user_id: fr, deep_link: '' }]);
    });

    test('a template broadcast is delivered by its template; then the broadcast is sent', async () => {
      const id = await broadcast({ country: 'AQ', channels: ['in_app'], template: true });
      const user = await member('AQ');
      await fanOut(id);
      expect((await rowsOf(id))[0]).toMatchObject({ template_code: TEMPLATE });
      await deliverAll(id, deps().deps);
      const [inbox] = await owner<{ template_code: string; deep_link: string }[]>`
        SELECT template_code, deep_link FROM inbox_items WHERE user_id = ${user}`;
      expect(inbox).toEqual({ template_code: TEMPLATE, deep_link: 'D7-Likes' });
      const settled = await inTx(settleBroadcasts);
      expect(settled.sent).toBeGreaterThanOrEqual(1);
      const after = await campaign(id);
      expect(after.status).toBe('sent');
      expect(after.sent_at).not.toBeNull();
      expect(after.stats.by_channel.in_app?.en?.sent).toBe(1);
    });

    test('a row whose broadcast was cancelled after the fan-out is not sent', async () => {
      const id = await broadcast({ country: 'AQ', channels: ['email'] });
      await member('AQ', { push: false });
      await fanOut(id);
      await owner`UPDATE broadcast_campaigns SET status = 'cancelled', cancelled_at = now()
                   WHERE id = ${id}`;
      const { emails, deps: d } = deps();
      const seen = await deliverAll(id, d);
      expect(seen.map((s) => s.outcome)).toEqual([
        { kind: 'suppressed', reason: BROADCAST_CANCELLED },
      ]);
      expect(ours(emails)).toHaveLength(0);
      expect((await rowsOf(id))[0]).toMatchObject({
        status: 'suppressed',
        error: BROADCAST_CANCELLED,
      });
    });

    test('a broadcast with nobody to reach is sent once its fan-out ends', async () => {
      const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
      await member('AQ', { status: 'suspended' });
      await fanOut(id);
      const after = await campaign(id);
      expect(after.status).toBe('sent');
      expect(after.stats.fan_out.rows).toBe(0);
      expect(after.stats.by_channel).toEqual({});
    });
  });

  test('an unreadable audience waits and is skipped; the job logs it by reason', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
    await owner`UPDATE broadcast_campaigns SET audience = '{"shoe_size": [9]}'::jsonb WHERE id = ${id}`;
    const summary = await fanOutBroadcasts(inTx);
    expect(summary.waiting.audience_invalid).toBeGreaterThanOrEqual(1);
    expect((await campaign(id)).status).toBe('scheduled');
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      settings: () => ({ ...deps0(), inbox: null }),
      runMs: 50,
      pollMs: 1,
      now: () => (clock += 10),
    });
    await job.handle({}, { database: worker, logger });
    const text = JSON.stringify(logger.lines);
    expect(text).toContain('broadcasts left scheduled');
    expect(text).toContain('audience_invalid');
    expect(text).not.toContain('@example.test');
  });

  test('the job fans out and logs the counts', async () => {
    const id = await broadcast({ country: 'AQ', channels: ['in_app'] });
    await member('AQ');
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      settings: () => ({ ...deps0(), inbox: null }),
      runMs: 50,
      pollMs: 1,
      now: () => (clock += 10),
    });
    await job.handle({}, { database: worker, logger });
    expect(await rowsOf(id)).toHaveLength(1);
    expect(JSON.stringify(logger.lines)).toContain('broadcasts fanned out');
    // refreshStats alone keeps what the fan-out wrote.
    await inTx((tx) => refreshStats(tx, id));
    expect((await campaign(id)).stats.fan_out.rows).toBe(1);
  });

  test('the job writes notifications.broadcast_fan_out_batch members a batch, read when the run starts (P-1008)', async () => {
    const id = await broadcast({ country: 'GS', channels: ['in_app'] });
    for (let i = 0; i < 101; i += 1) await member('GS');
    const set = (value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb
             WHERE key = 'notifications.broadcast_fan_out_batch'`;
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      settings: () => ({ ...deps0(), inbox: null }),
      runMs: 50,
      pollMs: 1,
      now: () => (clock += 10),
    });
    try {
      await set('100');
      await job.handle({}, { database: worker, logger });
    } finally {
      await set('1000');
    }
    expect(await rowsOf(id)).toHaveLength(101);
    // 101 members at 100 a batch: two batches (the coded 1000 would take one).
    const line = logger.lines.find((l) => JSON.stringify(l).includes('broadcasts fanned out'));
    expect(JSON.stringify(line)).toContain('"batches":2');
  });

  const deps0 = () => {
    const recording = createRecordingSenders();
    return {
      sender: recording.email,
      smsSenders: {},
      cipher,
    };
  };
});
