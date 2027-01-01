import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { readBoundedSettings } from '../config/settings';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import {
  BADGE_SLA_TYPE,
  checkBadgeSla,
  checkDefaultPartitions,
  checkMediaDeletesFailing,
  checkMfaGaps,
  checkNotificationFailures,
  checkSignatureSpikes,
  DEFAULT_PARTITION_TYPE,
  MEDIA_DELETES_FAILING_TYPE,
  MFA_GAP_TYPE,
  NOTIFICATION_FAILURE_TYPE,
  OPS_SETTINGS,
  opsChecks,
  SIGNATURE_SPIKE_TYPE,
  type OpsSettings,
} from './ops-checks';
import { recordingLogger } from '../platform/test-support';
import { PARTITIONED_TABLES } from './partitions-ensure';

// P-1089 (TRX-865): `ops.checks` on PostgreSQL, as app_worker. Each test runs in a transaction
// that is rolled back. The MFA check is limited to the test's own admins and the partition check
// to a temporary partitioned table of its own (or a real one in the rolled-back transaction),
// as the shared database may hold other suites' admins and rows; the bell rows counted are
// those of the test's own super admin.

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!databaseTestsReady)('ops.checks on PostgreSQL (P-1089)', () => {
  let database: Database;
  let S: OpsSettings;

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    S = await readBoundedSettings(database.sql, OPS_SETTINGS);
  });
  afterAll(async () => {
    await database.close();
  });

  const rolledBack = async <T>(fn: (tx: QuerySql) => Promise<T>): Promise<T> => {
    try {
      await database.sql.begin(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };

  const admin = async (tx: QuerySql, label: string) => {
    const id = crypto.randomUUID();
    await tx`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`p1089-ops-${label}-${id}@example.com`}, 'Synthetic Admin', 'Tester',
              'active', 'not-a-real-hash')`;
    return id;
  };
  const factor = (tx: QuerySql, adminId: string, revoked: string | null = null) => tx`
    INSERT INTO admin_mfa_factors (admin_id, kind, label, totp_secret_enc, confirmed_at, revoked_at)
    VALUES (${adminId}, 'totp', 'synthetic', '\\x00'::bytea, now(), ${revoked}::timestamptz)`;
  const superAdmin = async (tx: QuerySql) => {
    const id = await admin(tx, 'super');
    await factor(tx, id);
    await tx`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${id}, r.id, 'global' FROM admin_roles r WHERE r.key = 'super_admin'`;
    return id;
  };
  const bell = (tx: QuerySql, adminId: string, type: string) =>
    tx<{ priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${adminId}::uuid AND type = ${type} ORDER BY created_at, dedupe_key`;

  test('security.mfa_gap: an active admin without a live factor is raised once, priority 1; one with a factor is not', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const gap = await admin(tx, 'gap');
      const covered = await admin(tx, 'covered');
      await factor(tx, covered);
      const only = { onlyAdminIds: [gap, covered] };
      const first = await checkMfaGaps(tx, only);
      const second = await checkMfaGaps(tx, only);
      return { gap, first, second, bell: [...(await bell(tx, watcher, MFA_GAP_TYPE))] };
    });
    expect(out.first.gaps).toBe(1);
    expect(out.second).toEqual({ gaps: 1, notified: 0 });
    expect(out.bell).toEqual([
      {
        priority: 1,
        title: out.gap,
        link: `/access/admins/${out.gap}`,
        dedupe_key: `${MFA_GAP_TYPE}:${out.gap}:never`,
      },
    ]);
  });

  test('security.mfa_gap: no gap, no notice; a new gap after a revoked factor is a new episode', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const someone = await admin(tx, 'someone');
      await factor(tx, someone);
      const clean = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      const cleanBell = (await bell(tx, watcher, MFA_GAP_TYPE)).length;
      // The factor is revoked: a gap. Then a new factor, revoked later: a second episode.
      await tx`UPDATE admin_mfa_factors SET revoked_at = '2026-12-01T00:00:00Z' WHERE admin_id = ${someone}`;
      const first = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      await factor(tx, someone);
      const closed = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      await tx`UPDATE admin_mfa_factors SET revoked_at = '2026-12-02T00:00:00Z'
                WHERE admin_id = ${someone} AND revoked_at IS NULL`;
      const again = await checkMfaGaps(tx, { onlyAdminIds: [someone] });
      return {
        someone,
        clean,
        cleanBell,
        first,
        closed,
        again,
        keys: (await bell(tx, watcher, MFA_GAP_TYPE)).map((r) => r.dedupe_key),
      };
    });
    expect(out.clean).toEqual({ gaps: 0, notified: 0 });
    expect(out.cleanBell).toBe(0);
    expect(out.first.gaps).toBe(1);
    expect(out.closed.gaps).toBe(0);
    expect(out.again.gaps).toBe(1);
    expect(out.keys).toEqual([
      `${MFA_GAP_TYPE}:${out.someone}:2026-12-01T00:00:00.000000Z`,
      `${MFA_GAP_TYPE}:${out.someone}:2026-12-02T00:00:00.000000Z`,
    ]);
  });

  const scratchParent = async (tx: QuerySql) => {
    await tx`CREATE TEMP TABLE t_p1089_parent (at timestamptz NOT NULL) PARTITION BY RANGE (at)`;
    await tx`CREATE TEMP TABLE t_p1089_parent_default PARTITION OF t_p1089_parent DEFAULT`;
    return 't_p1089_parent';
  };

  test('db.default_partition: an empty DEFAULT partition raises nothing; one row raises it, priority 1, once a day', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      const table = await scratchParent(tx);
      const now = new Date('2026-12-27T10:00:00Z');
      const empty = await checkDefaultPartitions(tx, { tables: [table], now });
      await tx`INSERT INTO t_p1089_parent (at) VALUES ('2001-01-01T00:00:00Z')`;
      const first = await checkDefaultPartitions(tx, { tables: [table], now });
      const sameDay = await checkDefaultPartitions(tx, {
        tables: [table],
        now: new Date('2026-12-27T23:00:00Z'),
      });
      const nextDay = await checkDefaultPartitions(tx, {
        tables: [table],
        now: new Date('2026-12-28T00:05:00Z'),
      });
      return {
        empty,
        first,
        sameDay,
        nextDay,
        bell: [...(await bell(tx, watcher, DEFAULT_PARTITION_TYPE))],
      };
    });
    expect(out.empty).toEqual({ tables: [], notified: 0 });
    expect(out.first.tables).toEqual(['t_p1089_parent']);
    expect(out.sameDay.notified).toBe(0);
    expect(out.nextDay.notified).toBeGreaterThanOrEqual(1);
    expect(out.bell).toEqual([
      {
        priority: 1,
        title: 't_p1089_parent',
        link: '/platform/jobs',
        dedupe_key: `${DEFAULT_PARTITION_TYPE}:t_p1089_parent:2026-12-27`,
      },
      {
        priority: 1,
        title: 't_p1089_parent',
        link: '/platform/jobs',
        dedupe_key: `${DEFAULT_PARTITION_TYPE}:t_p1089_parent:2026-12-28`,
      },
    ]);
  });

  test('P-1394 media.deletes_failing: raised once at three failed retries, priority 1, titled by the count; fewer raise nothing', async () => {
    // The worker login cannot add rows (roles.sql): the owner adds them, dated first of all, so the
    // episode key is this test's oldest row; they are removed after.
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const tag = crypto.randomUUID();
    try {
      const [oldest] = await owner<{ id: string }[]>`
        INSERT INTO media_object_deletions (bucket, storage_key, source, requested_at, attempts)
        VALUES ('quarantine', ${`cms/${tag}/a.jpg`}, 'story_photo_unpromote',
                '2000-01-01T00:00:00Z', 2)
        RETURNING id::text AS id`;
      await owner`
        INSERT INTO media_object_deletions (bucket, storage_key, source, requested_at, attempts)
        VALUES ('variants', ${`cms/${tag}/b.webp`}, 'story_photo_unpromote',
                '2000-01-01T00:00:01Z', 3)`;
      const out = await rolledBack(async (tx) => {
        const watcher = await superAdmin(tx);
        // Below the threshold for the first: only one row counts.
        const first = await checkMediaDeletesFailing(tx);
        const again = await checkMediaDeletesFailing(tx);
        // A higher threshold: nothing is failing enough to raise.
        const none = await checkMediaDeletesFailing(tx, { attempts: 99 });
        return {
          first,
          again,
          none,
          bell: [...(await bell(tx, watcher, MEDIA_DELETES_FAILING_TYPE))],
        };
      });
      expect(out.first.failing).toBeGreaterThanOrEqual(1);
      expect(out.first.notified).toBeGreaterThanOrEqual(1);
      expect(out.again.notified).toBe(0);
      expect(out.none).toEqual({ failing: 0, notified: 0 });
      expect(out.bell).toHaveLength(1);
      expect(out.bell[0]).toMatchObject({ priority: 1, link: '/platform/jobs' });
      expect(out.bell[0]!.dedupe_key.startsWith(`${MEDIA_DELETES_FAILING_TYPE}:`)).toBe(true);
      expect(out.bell[0]!.dedupe_key).not.toBe(`${MEDIA_DELETES_FAILING_TYPE}:${oldest!.id}`);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key LIKE ${`cms/${tag}/%`}`;
      await owner.end();
    }
  });

  test('db.default_partition on a real table: a 2001 rollup lands in api_request_rollups_default and is raised', async () => {
    const out = await rolledBack(async (tx) => {
      await superAdmin(tx);
      await tx`
        INSERT INTO api_request_rollups (bucket_start, route_key, method, status_class, requests)
        VALUES ('2001-01-01T00:00:00Z', '/v1/p1089/default', 'GET', 2, 1)`;
      return checkDefaultPartitions(tx, { tables: ['api_request_rollups'] });
    });
    expect(out.tables).toEqual(['api_request_rollups']);
    // Every table the check reads by default has a DEFAULT partition.
    const missing = await database.sql<{ table: string }[]>`
      SELECT t AS table FROM unnest(${[...PARTITIONED_TABLES]}::text[]) AS t
       WHERE to_regclass(t || '_default') IS NULL`;
    expect([...missing]).toEqual([]);
  });

  test('the ops.checks job runs both checks and logs what it found (the handler)', async () => {
    const lines = await rolledBack(async (tx) => {
      // Positive control: one MFA gap of the test's own, so the run finds at least one row.
      const gapless = await admin(tx, 'handler');
      await tx`UPDATE admin_users SET status = 'active' WHERE id = ${gapless}`;
      const logger = recordingLogger();
      await opsChecks.handle({}, { database: { sql: tx } as unknown as Database, logger });
      return logger.lines;
    });
    const line = lines.find(
      (l) => l.message === 'ops checks found rows' || l.message === 'ops checks clean',
    );
    // The admin with no factor is a gap, so the run found rows and says how many.
    expect(line?.message).toBe('ops checks found rows');
    const fields = line?.fields ?? {};
    expect(typeof fields.mfaGaps).toBe('number');
    expect(Number(fields.mfaGaps) >= 1).toBe(true);
    expect(Array.isArray(fields.defaultPartitions)).toBe(true);
    expect(typeof fields.badgesAtRisk).toBe('number');
    expect(Array.isArray(fields.failingChannels)).toBe(true);
    expect(Array.isArray(fields.signatureSpikes)).toBe(true);
  });

  // P-1099 (TRX-873): the badge SLA at risk, the notification failure rate and the webhook
  // signature spike. Notifications and webhook events are written at a synthetic time of their
  // own (5 April 2026), which no other suite writes; the badge check is limited to the test's own
  // applications.

  test('P-1099 keys: the job reads the seeded values', () => {
    expect(S).toEqual({
      atRiskPct: 80,
      slaHours: 24,
      failRatePct: 5,
      failWindow: 15,
      failMinSends: 20,
      sigMinInvalid: 10,
      sigWindow: 10,
    });
  });

  const reviewer = async (tx: QuerySql) => {
    const id = await admin(tx, 'reviewer');
    await tx`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${id}, r.id, 'global' FROM admin_roles r WHERE r.key = 'trust_safety_lead'`;
    return id;
  };
  const SUBMITTED = new Date('2026-04-05T00:00:00Z');
  const HOUR = 3_600_000;
  /** A paid application of a new synthetic member, submitted at SUBMITTED. */
  const application = async (
    tx: QuerySql,
    { status = 'submitted', slaHours = 24 }: { status?: string; slaHours?: number | null } = {},
  ) => {
    const userId = crypto.randomUUID();
    await tx`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${userId}, ${`p1099-${userId}@example.invalid`}, 'Test', 'active', 10)`;
    const due =
      slaHours === null ? null : new Date(SUBMITTED.getTime() + slaHours * HOUR).toISOString();
    const [row] = await tx<{ id: string }[]>`
      WITH paid AS (
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT ${userId}, p.product_id, p.id, p.provider, ${`tx-${userId}`}, ${`idem-${userId}`},
               'purchase', 'succeeded', p.amount_usd_cents, 'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider = 'google_play'
         ORDER BY p.version DESC LIMIT 1
        RETURNING id)
      INSERT INTO badge_applications (user_id, status, submitted_at, sla_due_at,
                                      payment_transaction_id, decided_at)
      SELECT ${userId}, ${status}::badge_status_t, ${SUBMITTED.toISOString()}::timestamptz,
             ${due}::timestamptz, paid.id,
             ${status === 'approved' ? SUBMITTED.toISOString() : null}::timestamptz
        FROM paid
      RETURNING id::text AS id`;
    return row!.id;
  };
  /** 80% of 24 hours after the submit: 19 h 12 min. */
  const AT_RISK = new Date(SUBMITTED.getTime() + 19.2 * HOUR);
  const justBefore = new Date(AT_RISK.getTime() - 1000);

  test('badge.sla_at_risk: at 80% of the SLA it is raised to badges.review holders, priority 1, titled by the id; a second earlier', async () => {
    const out = await rolledBack(async (tx) => {
      const holder = await reviewer(tx);
      const other = await admin(tx, 'other');
      const id = await application(tx);
      const early = await checkBadgeSla(tx, S, { now: justBefore, onlyIds: [id] });
      const due = await checkBadgeSla(tx, S, { now: AT_RISK, onlyIds: [id] });
      const again = await checkBadgeSla(tx, S, { now: AT_RISK, onlyIds: [id] });
      return {
        id,
        early,
        due,
        again,
        bell: [...(await bell(tx, holder, BADGE_SLA_TYPE))],
        otherBell: (await bell(tx, other, BADGE_SLA_TYPE)).length,
      };
    });
    expect(out.early).toEqual({ applications: [], notified: 0 });
    expect(out.due.applications).toEqual([out.id]);
    expect(out.due.notified).toBeGreaterThanOrEqual(1);
    expect(out.again).toEqual({ applications: [out.id], notified: 0 });
    expect(out.bell).toEqual([
      {
        priority: 1,
        title: out.id,
        link: '/overview',
        dedupe_key: `${BADGE_SLA_TYPE}:${out.id}:2026-04-05T00:00:00.000000Z`,
      },
    ]);
    expect(out.otherBell).toBe(0);
  });

  test('badge.sla_at_risk: once per submission; a resubmission is raised again', async () => {
    const out = await rolledBack(async (tx) => {
      const holder = await reviewer(tx);
      const id = await application(tx);
      const first = await checkBadgeSla(tx, S, { now: AT_RISK, onlyIds: [id] });
      const same = await checkBadgeSla(tx, S, { now: AT_RISK, onlyIds: [id] });
      // Resubmitted a day later, with a new 24-hour deadline.
      await tx`
        UPDATE badge_applications
           SET submitted_at = submitted_at + interval '1 day',
               sla_due_at = sla_due_at + interval '1 day'
         WHERE id = ${id}`;
      const later = new Date(AT_RISK.getTime() + 24 * HOUR);
      const resubmitted = await checkBadgeSla(tx, S, { now: later, onlyIds: [id] });
      const again = await checkBadgeSla(tx, S, { now: later, onlyIds: [id] });
      return {
        id,
        first,
        same,
        resubmitted,
        again,
        keys: (await bell(tx, holder, BADGE_SLA_TYPE)).map((r) => r.dedupe_key).sort(),
      };
    });
    expect(out.first.notified).toBeGreaterThanOrEqual(1);
    expect(out.same.notified).toBe(0);
    expect(out.resubmitted.notified).toBeGreaterThanOrEqual(1);
    expect(out.again.notified).toBe(0);
    expect(out.keys).toEqual([
      `${BADGE_SLA_TYPE}:${out.id}:2026-04-05T00:00:00.000000Z`,
      `${BADGE_SLA_TYPE}:${out.id}:2026-04-06T00:00:00.000000Z`,
    ]);
  });

  test('badge.sla_at_risk: per application, pending only (submitted, in_review); no deadline takes badge.sla_hours', async () => {
    const out = await rolledBack(async (tx) => {
      const holder = await reviewer(tx);
      const submitted = await application(tx);
      const inReview = await application(tx, { status: 'in_review' });
      const approved = await application(tx, { status: 'approved' });
      const noDeadline = await application(tx, { slaHours: null });
      const longer = await application(tx, { slaHours: 48 });
      const ids = [submitted, inReview, approved, noDeadline, longer];
      const result = await checkBadgeSla(tx, S, { now: AT_RISK, onlyIds: ids });
      return {
        expected: [submitted, inReview, noDeadline].sort(),
        result,
        titles: (await bell(tx, holder, BADGE_SLA_TYPE)).map((r) => r.title).sort(),
      };
    });
    expect(out.result.applications).toEqual(out.expected);
    expect(out.titles).toEqual(out.expected);
  });

  const LATER = Date.UTC(2026, 3, 5, 3, 0) / 60_000;
  const minuteIso = (minute: number) => new Date(minute * 60_000).toISOString();
  let templateCode = '';
  const send = async (
    tx: QuerySql,
    {
      channel = 'email',
      status,
      minute = LATER - 1,
      count = 1,
    }: {
      channel?: string;
      status: string;
      minute?: number;
      count?: number;
    },
  ) => {
    if (!templateCode) {
      const [row] = await tx<{ code: string }[]>`
        SELECT code FROM notification_templates ORDER BY code LIMIT 1`;
      templateCode = row!.code;
    }
    await tx`
      INSERT INTO notifications (template_code, channel, locale, status, recipient_kind,
                                 recipient_enc, recipient_hash, created_at)
      SELECT ${templateCode}, ${channel}::notif_channel_t, 'en', ${status}::delivery_status_t,
             'waitlist', '\\x00'::bytea, sha256(convert_to(gen_random_uuid()::text, 'UTF8')),
             ${minuteIso(minute)}::timestamptz
        FROM generate_series(1, ${count})`;
  };
  const failures = (fill: (tx: QuerySql) => Promise<unknown>) =>
    rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      await fill(tx);
      const out = await checkNotificationFailures(tx, S, { now: new Date(LATER * 60_000) });
      return {
        channels: [...out.channels.keys()],
        out,
        bell: [...(await bell(tx, watcher, NOTIFICATION_FAILURE_TYPE))],
      };
    });

  test('notifications.failure_rate: 6 failed of 100 sends raises it for the channel, priority 1; 5 of 100 (exactly 5%) does not', async () => {
    const over = await failures(async (tx) => {
      await send(tx, { status: 'sent', count: 50 });
      await send(tx, { status: 'delivered', count: 40 });
      await send(tx, { status: 'opened', count: 4 });
      await send(tx, { status: 'failed', count: 6 });
    });
    expect(over.channels).toEqual(['email']);
    const episode = over.out.channels.get('email');
    expect(over.bell).toEqual([
      {
        priority: 1,
        title: 'email',
        link: '/platform/vendors',
        dedupe_key: `${NOTIFICATION_FAILURE_TYPE}:email:${episode}`,
      },
    ]);
    const at5 = await failures(async (tx) => {
      await send(tx, { status: 'sent', count: 95 });
      await send(tx, { status: 'failed', count: 5 });
    });
    expect(at5.channels).toEqual([]);
    expect(at5.bell).toEqual([]);
  });

  test('notifications.failure_rate: the min_sends floor; unsent rows are not sends', async () => {
    // 19 sends, 2 failed (over 10%): under the floor, with queued, batched, throttled and
    // suppressed rows that are not sends.
    const below = await failures(async (tx) => {
      await send(tx, { status: 'sent', count: 17 });
      await send(tx, { status: 'failed', count: 2 });
      for (const status of ['queued', 'batched', 'throttled', 'suppressed'])
        await send(tx, { status });
    });
    expect(below.channels).toEqual([]);
    const at20 = await failures(async (tx) => {
      await send(tx, { status: 'sent', count: 18 });
      await send(tx, { status: 'failed', count: 2 });
    });
    expect(at20.channels).toEqual(['email']);
  });

  test('notifications.failure_rate: per channel, in the window only', async () => {
    const out = await failures(async (tx) => {
      // Non-member rows (the fixture) take e-mail, SMS or WhatsApp only.
      await send(tx, { channel: 'sms', status: 'sent', count: 18 });
      await send(tx, { channel: 'sms', status: 'failed', count: 2 });
      await send(tx, { channel: 'email', status: 'sent', count: 20 });
      // Sixteen minutes before: out of the 15-minute window.
      await send(tx, { channel: 'email', status: 'failed', count: 20, minute: LATER - 16 });
    });
    expect(out.channels).toEqual(['sms']);
    expect(out.bell.map((r) => r.title)).toEqual(['sms']);
  });

  test('notifications.failure_rate: once per episode, across runs', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      await send(tx, { status: 'sent', count: 18, minute: LATER - 3 });
      await send(tx, { status: 'failed', count: 2, minute: LATER - 3 });
      const first = await checkNotificationFailures(tx, S, { now: new Date(LATER * 60_000) });
      const again = await checkNotificationFailures(tx, S, { now: new Date(LATER * 60_000) });
      const later = await checkNotificationFailures(tx, S, {
        now: new Date((LATER + 5) * 60_000),
      });
      return {
        first,
        again,
        later,
        keys: (await bell(tx, watcher, NOTIFICATION_FAILURE_TYPE)).length,
      };
    });
    expect(out.first.channels.get('email')).toBe(minuteIso(LATER - 2));
    expect(out.again.notified).toBe(0);
    expect(out.later.channels.get('email')).toBe(minuteIso(LATER - 2));
    expect(out.later.notified).toBe(0);
    expect(out.keys).toBe(1);
  });

  const webhook = (
    tx: QuerySql,
    {
      provider = 'termii',
      valid = false,
      minute = LATER - 1,
      count = 1,
    }: {
      provider?: string;
      valid?: boolean;
      minute?: number;
      count?: number;
    },
  ) => tx`
    INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status,
                                received_at)
    SELECT ${provider}, gen_random_uuid()::text, 'p1099.test', ${valid}, '{}'::jsonb, 'ignored',
           ${minuteIso(minute)}::timestamptz
      FROM generate_series(1, ${count})`;
  const spikes = (fill: (tx: QuerySql) => Promise<unknown>) =>
    rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      await fill(tx);
      const out = await checkSignatureSpikes(tx, S, { now: new Date(LATER * 60_000) });
      return {
        providers: [...out.providers.keys()],
        out,
        bell: [...(await bell(tx, watcher, SIGNATURE_SPIKE_TYPE))],
      };
    });

  test('webhooks.signature_spike: 10 invalid signatures in 10 minutes raise it for the provider, priority 1; 9 do not', async () => {
    const over = await spikes((tx) => webhook(tx, { count: 10, minute: LATER - 10 }));
    expect(over.providers).toEqual(['termii']);
    expect(over.bell).toEqual([
      {
        priority: 1,
        title: 'termii',
        link: '/platform/webhooks',
        dedupe_key: `${SIGNATURE_SPIKE_TYPE}:termii:${over.out.providers.get('termii')}`,
      },
    ]);
    const nine = await spikes((tx) => webhook(tx, { count: 9 }));
    expect(nine.providers).toEqual([]);
    expect(nine.bell).toEqual([]);
    // Eleven minutes back is out of the window.
    const old = await spikes(async (tx) => {
      await webhook(tx, { count: 9 });
      await webhook(tx, { minute: LATER - 11 });
    });
    expect(old.providers).toEqual([]);
  });

  test('webhooks.signature_spike: per provider; valid signatures are not counted', async () => {
    const out = await spikes(async (tx) => {
      await webhook(tx, { provider: 'termii', count: 10 });
      await webhook(tx, { provider: 'resend', count: 9 });
      await webhook(tx, { provider: 'resend', valid: true, count: 20 });
    });
    expect(out.providers).toEqual(['termii']);
    expect(out.bell.map((r) => r.title)).toEqual(['termii']);
  });

  test('webhooks.signature_spike: once per episode; a quiet window ends it and the next spike is new', async () => {
    const out = await rolledBack(async (tx) => {
      const watcher = await superAdmin(tx);
      await webhook(tx, { count: 10 });
      const first = await checkSignatureSpikes(tx, S, { now: new Date(LATER * 60_000) });
      const again = await checkSignatureSpikes(tx, S, { now: new Date((LATER + 5) * 60_000) });
      const quiet = await checkSignatureSpikes(tx, S, { now: new Date((LATER + 10) * 60_000) });
      await webhook(tx, { count: 10, minute: LATER + 14 });
      const second = await checkSignatureSpikes(tx, S, { now: new Date((LATER + 15) * 60_000) });
      return {
        first,
        again,
        quiet,
        second,
        keys: (await bell(tx, watcher, SIGNATURE_SPIKE_TYPE)).map((r) => r.dedupe_key),
      };
    });
    expect(out.first.providers.get('termii')).toBe(minuteIso(LATER));
    expect(out.again.notified).toBe(0);
    expect(out.again.providers.get('termii')).toBe(minuteIso(LATER));
    expect(out.quiet.providers.size).toBe(0);
    expect(out.second.providers.get('termii')).toBe(minuteIso(LATER + 15));
    expect(out.keys).toEqual([
      `${SIGNATURE_SPIKE_TYPE}:termii:${minuteIso(LATER)}`,
      `${SIGNATURE_SPIKE_TYPE}:termii:${minuteIso(LATER + 15)}`,
    ]);
  });
});
