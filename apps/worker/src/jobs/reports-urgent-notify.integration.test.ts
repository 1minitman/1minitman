import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { adminChannel } from '../realtime/admin-events';
import {
  URGENT_REPORT_EVENT,
  URGENT_REPORT_PERMISSION,
  createReportsUrgentNotify,
  notifyUrgentReports,
  urgentReportDedupeKey,
  urgentRedisFromEnv,
  type UrgentEventRedis,
} from './reports-urgent-notify';

// MOD-09 rule 2 (P-0651, TRX-432) on PostgreSQL, as the worker: an urgent report rings the bell
// of the admins whose cases.read scope covers its case, once each, and their stream frames go after
// the commit carrying the ref and the link only; a non-urgent reason rings no one; a report nobody
// covers is logged and retried. Each run is limited to this file's reports (`onlyReports`), as the
// suites share one database; admins of other suites may also be told, so the checks are on this
// file's own admins. Fixtures are written as the owner and removed again.

const ready = databaseTestsReady && Boolean(migrationUrl);
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!ready)('reports.urgent_notify on PostgreSQL (P-0651)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  const reports: string[] = [];
  const cases: string[] = [];
  const admins: string[] = [];
  const roles: string[] = [];
  let testPermission: string;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    testPermission = `test.urgent_${letters(run)}`;
    await owner`INSERT INTO admin_permissions (key, domain, description)
                VALUES (${testPermission}, 'test', 'P-0651 test permission that nobody holds')`;
  });

  afterAll(async () => {
    const dedupe = reports.map(urgentReportDedupeKey);
    await owner`DELETE FROM admin_notifications WHERE dedupe_key = ANY(${dedupe})`;
    await owner`DELETE FROM reports WHERE id = ANY(${`{${reports.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM moderation_cases WHERE id = ANY(${`{${cases.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_user_roles WHERE admin_id = ANY(${`{${admins.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_role_permissions WHERE role_id = ANY(${`{${roles.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_roles WHERE id = ANY(${`{${roles.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_users WHERE id = ANY(${`{${admins.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${`{${users.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_permissions WHERE key = ${testPermission}`;
    await owner.end();
    await worker.close();
  });

  /** An active admin holding `permission` in one scope. */
  const admin = async (
    scopeKind: string,
    scopeValue: string | null,
    permission = URGENT_REPORT_PERMISSION,
  ) => {
    const tag = `${letters(run)}_${letters(String(admins.length))}`;
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`urgent.${tag}@example.test`}, 'Synthetic Admin', ${`Urgent ${tag}`}, 'active', 'x')
      RETURNING id::text AS id`;
    admins.push(user!.id);
    const [role] = await owner<{ id: string }[]>`
      INSERT INTO admin_roles (key, name, description)
      VALUES (${`t_urgent_${tag}`}, ${`Urgent ${tag}`}, 'P-0651 synthetic role for the urgent report job')
      RETURNING id::text AS id`;
    roles.push(role!.id);
    await owner`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role!.id}, ${permission})`;
    await owner`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value)
                VALUES (${user!.id}, ${role!.id}, ${scopeKind}::scope_kind_t, ${scopeValue})`;
    return user!.id;
  };

  /** A report with its case, in `country`, for `reason`. */
  const report = async (reason: string, country = 'GH', status = 'open') => {
    const [reporter, reported] = [crypto.randomUUID(), crypto.randomUUID()];
    users.push(reporter, reported);
    await owner`INSERT INTO users (id, email, first_name, country)
                VALUES (${reporter}, ${`urg-a-${reporter}@example.test`}, 'Synthetic', ${country}),
                       (${reported}, ${`urg-b-${reported}@example.test`}, 'Synthetic', ${country})`;
    const reportId = crypto.randomUUID();
    const [kase] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, subject_user_id, country, priority, sla_due_at)
      VALUES ('report', 'reports', ${reportId}, ${reported}, ${country}, 5, now() + interval '60 minutes')
      RETURNING id::text AS id`;
    cases.push(kase!.id);
    const [row] = await owner<{ public_ref: string }[]>`
      INSERT INTO reports (id, reporter_id, reported_user_id, subject_type, context, reason_key, severity,
                           sla_due_at, status, case_id)
      VALUES (${reportId}, ${reporter}, ${reported}, 'user', 'chat_actions', ${reason}, 5,
              now() + interval '60 minutes', ${status}::report_status_t, ${kase!.id})
      RETURNING public_ref`;
    reports.push(reportId);
    return { id: reportId, ref: row!.public_ref, caseId: kase!.id };
  };

  const bellsOf = async (reportId: string) =>
    (
      await owner<
        {
          admin_id: string;
          type: string;
          priority: number;
          title: string;
          body: string | null;
          link: string;
        }[]
      >`
        SELECT admin_id::text AS admin_id, type, priority, title, body, link FROM admin_notifications
         WHERE dedupe_key = ${urgentReportDedupeKey(reportId)}`
    ).map((r) => ({ ...r }));

  /** A Redis stand-in that records each frame and whether its bell was committed when it went. */
  const recordingRedis = () => {
    const frames: { channel: string; message: Record<string, unknown>; committed: boolean }[] = [];
    const redis: UrgentEventRedis = {
      publish: async (channel, message) => {
        const parsed = JSON.parse(message) as { data: { report_id: string } };
        const seen = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM admin_notifications
           WHERE dedupe_key = ${urgentReportDedupeKey(parsed.data.report_id)}`;
        frames.push({ channel, message: parsed, committed: seen[0]!.n > 0 });
        return 1;
      },
      close: () => undefined,
    };
    return { redis, frames };
  };

  test('scope: global, the case’s country and the report queue are told; another country and a city scope are not', async () => {
    const urgent = await report('harass', 'GH');
    const global = await admin('global', null);
    const ghana = await admin('country', 'GH');
    const nigeria = await admin('country', 'NG');
    const city = await admin('city', 'Accra');
    const queue = await admin('queue', 'report');
    const { redis } = recordingRedis();
    await notifyUrgentReports(worker, redis, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    const told = new Set((await bellsOf(urgent.id)).map((b) => b.admin_id));
    expect([global, ghana, nigeria, city, queue].map((id) => told.has(id))).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
  });

  test('a report with no case reaches the global holders, and no scoped admin', async () => {
    const urgent = await report('harass', 'GH');
    await owner`UPDATE reports SET case_id = NULL WHERE id = ${urgent.id}`;
    const global = await admin('global', null);
    const ghana = await admin('country', 'GH');
    await notifyUrgentReports(worker, null, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    const told = (await bellsOf(urgent.id)).filter((b) => [global, ghana].includes(b.admin_id));
    expect(told.map((b) => [b.admin_id, b.link])).toEqual([[global, '/safety/reports']]);
  });

  test('queue and own scopes: the report queue while unclaimed, not once another admin claims it; another queue never; an own scope only for their claim', async () => {
    const free = await report('harass', 'GH');
    const takenByOther = await report('harass', 'GH');
    const mine = await report('harass', 'GH');
    const reportQueue = await admin('queue', 'report');
    const mediaQueue = await admin('queue', 'media_review');
    const ownScoped = await admin('own', null);
    const otherAdmin = await admin('own', null);
    await owner`UPDATE moderation_cases SET status = 'claimed', claimed_by = ${otherAdmin}
                 WHERE id = ${takenByOther.caseId}`;
    await owner`UPDATE moderation_cases SET status = 'claimed', claimed_by = ${ownScoped}
                 WHERE id = ${mine.caseId}`;
    await notifyUrgentReports(worker, null, {
      logger: recordingLogger(),
      onlyReports: [free.id, takenByOther.id, mine.id],
    });
    const toldOn = async (r: { id: string }) =>
      new Set((await bellsOf(r.id)).map((b) => b.admin_id));
    const onFree = await toldOn(free);
    const onTaken = await toldOn(takenByOther);
    const onMine = await toldOn(mine);
    expect({
      queueFree: onFree.has(reportQueue),
      queueTakenByOther: onTaken.has(reportQueue),
      queueOwnClaim: onMine.has(reportQueue),
      otherQueue: [onFree, onTaken, onMine].some((s) => s.has(mediaQueue)),
      ownOnTheirClaim: onMine.has(ownScoped),
      ownOnFree: onFree.has(ownScoped),
      claimerOnTheirClaim: onTaken.has(otherAdmin),
    }).toEqual({
      queueFree: true,
      queueTakenByOther: false,
      queueOwnClaim: false,
      otherQueue: false,
      ownOnTheirClaim: true,
      ownOnFree: false,
      claimerOnTheirClaim: true,
    });
  });

  test('a batch of one still takes every report in one run, oldest first', async () => {
    const older = await report('harass', 'GH');
    const newer = await report('minor', 'GH');
    const ghana = await admin('country', 'GH');
    const outcome = await notifyUrgentReports(worker, null, {
      logger: recordingLogger(),
      onlyReports: [older.id, newer.id],
      batchSize: 1,
    });
    expect(outcome.reports).toBe(2);
    for (const r of [older, newer]) {
      expect((await bellsOf(r.id)).some((b) => b.admin_id === ghana)).toBe(true);
    }
  });

  test('a report locked by another transaction is skipped (SKIP LOCKED), then rung once it is free', async () => {
    const urgent = await report('harass', 'GH');
    const ghana = await admin('country', 'GH');
    const holder = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    try {
      await holder.begin(async (tx) => {
        await tx`SELECT id FROM reports WHERE id = ${urgent.id} FOR UPDATE`;
        const whileLocked = await notifyUrgentReports(worker, null, {
          logger: recordingLogger(),
          onlyReports: [urgent.id],
        });
        expect(whileLocked.reports).toBe(0);
      });
    } finally {
      await holder.end();
    }
    expect(await bellsOf(urgent.id)).toEqual([]);
    await notifyUrgentReports(worker, null, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    expect((await bellsOf(urgent.id)).some((b) => b.admin_id === ghana)).toBe(true);
  });

  test('migration 0202: reports.urgent_notify runs every minute and is not destructive', async () => {
    const [row] = await owner<{ cron: string | null; destructive: boolean }[]>`
      SELECT cron, is_destructive AS destructive FROM worker_jobs WHERE name = 'reports.urgent_notify'`;
    expect(row).toEqual({ cron: '* * * * *', destructive: false });
  });

  test('once per admin and report: a second run rings no one again and sends no frame', async () => {
    const urgent = await report('minor', 'GH');
    const ghana = await admin('country', 'GH');
    const first = recordingRedis();
    await notifyUrgentReports(worker, first.redis, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    const second = recordingRedis();
    const outcome = await notifyUrgentReports(worker, second.redis, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    expect((await bellsOf(urgent.id)).filter((b) => b.admin_id === ghana)).toHaveLength(1);
    expect(outcome).toEqual({ reports: 0, bells: 0, unbelled: 0, framesFailed: 0 });
    expect(second.frames).toEqual([]);
  });

  test('a non-urgent reason, or a resolved report, rings no one', async () => {
    const fake = await report('fake', 'GH');
    const resolved = await report('harass', 'GH', 'dismissed');
    await admin('global', null);
    const { redis, frames } = recordingRedis();
    await notifyUrgentReports(worker, redis, {
      logger: recordingLogger(),
      onlyReports: [fake.id, resolved.id],
    });
    expect([await bellsOf(fake.id), await bellsOf(resolved.id)]).toEqual([[], []]);
    expect(frames).toEqual([]);
  });

  test('the bell and the frame carry the ref and the link only, and each frame goes after the commit, to its admin', async () => {
    const urgent = await report('harass', 'GH');
    const ghana = await admin('country', 'GH');
    const { redis, frames } = recordingRedis();
    await notifyUrgentReports(worker, redis, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
    });
    const bell = (await bellsOf(urgent.id)).find((b) => b.admin_id === ghana)!;
    expect(bell).toEqual({
      admin_id: ghana,
      type: 'report.urgent',
      priority: 1,
      title: `Urgent report ${urgent.ref}`,
      body: null,
      link: `/safety/cases/${urgent.caseId}`,
    });
    const mine = frames.find((f) => f.channel === adminChannel(ghana))!;
    expect(mine.committed).toBe(true);
    expect(mine.message).toMatchObject({
      type: URGENT_REPORT_EVENT,
      data: {
        report_id: urgent.id,
        public_ref: urgent.ref,
        link: `/safety/cases/${urgent.caseId}`,
      },
      permission: null,
    });
    expect(Object.keys(mine.message.data as object).sort()).toEqual([
      'link',
      'public_ref',
      'report_id',
    ]);
    // Nothing names the reporter, the reported member or the reason.
    const said = JSON.stringify([bell, mine.message]);
    expect(said).not.toContain('harass');
    const [ids] = await owner<{ reporter: string; reported: string }[]>`
      SELECT reporter_id::text AS reporter, reported_user_id::text AS reported FROM reports WHERE id = ${urgent.id}`;
    expect(said).not.toContain(ids!.reporter);
    expect(said).not.toContain(ids!.reported);
  });

  test('a report nobody covers is logged by its ref, not rung, and taken again by the next run', async () => {
    const urgent = await report('harass', 'GH');
    const logger = recordingLogger();
    const outcome = await notifyUrgentReports(worker, null, {
      logger,
      onlyReports: [urgent.id],
      permission: testPermission,
    });
    expect(outcome.unbelled).toBe(1);
    expect(await bellsOf(urgent.id)).toEqual([]);
    expect(logger.lines.find((l) => l.level === 'error')?.fields).toEqual({ report: urgent.ref });
    // Once someone holds it, the next run rings them.
    const holder = await admin('global', null, testPermission);
    await notifyUrgentReports(worker, null, {
      logger: recordingLogger(),
      onlyReports: [urgent.id],
      permission: testPermission,
    });
    expect((await bellsOf(urgent.id)).map((b) => b.admin_id)).toEqual([holder]);
  });

  // P-1086 (TRX-862; P-1082 #12): reports.unbelled_alert_minutes at its seeded 15.
  test('a report nobody covers for 15 minutes raises job.failed once by its id; a newer one, and an older one that rang, do not; each is still taken again', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    // A permission nobody holds (the file's own one gains a holder in an earlier test).
    const nobody = `test.unbelled_${letters(run)}`;
    await owner`INSERT INTO admin_permissions (key, domain, description)
                VALUES (${nobody}, 'test', 'P-1086 test permission that nobody holds')`;
    try {
      const old = await report('harass', 'GH');
      const recent = await report('harass', 'GH');
      await owner`UPDATE reports SET created_at = now() - interval '20 minutes' WHERE id = ${old.id}`;
      await owner`UPDATE reports SET created_at = now() - interval '5 minutes' WHERE id = ${recent.id}`;
      const options = {
        onlyReports: [old.id, recent.id],
        permission: nobody,
        notifier: postgresFailureNotifier(worker),
      };
      for (let n = 0; n < 2; n += 1) {
        const outcome = await notifyUrgentReports(worker, null, {
          ...options,
          logger: recordingLogger(),
        });
        expect(outcome.unbelled).toBe(2);
      }
      expect(await watcher.jobFailed('reports.urgent_notify', old.id)).toBe(1);
      expect(await watcher.jobFailed('reports.urgent_notify', recent.id)).toBe(0);
      // An old report that someone covers rings, and never alerts.
      const rung = await report('harass', 'GH');
      await owner`UPDATE reports SET created_at = now() - interval '20 minutes' WHERE id = ${rung.id}`;
      await admin('global', null);
      const outcome = await notifyUrgentReports(worker, null, {
        logger: recordingLogger(),
        onlyReports: [rung.id],
        notifier: postgresFailureNotifier(worker),
      });
      expect(outcome).toMatchObject({ reports: 1, unbelled: 0 });
      expect(await watcher.jobFailed('reports.urgent_notify', rung.id)).toBe(0);
    } finally {
      await watcher.remove();
      await owner`DELETE FROM admin_permissions WHERE key = ${nobody}`;
    }
  });

  test('the job’s wiring tells cases.read holders, and a failed frame is logged, not fatal', async () => {
    expect(URGENT_REPORT_PERMISSION).toBe('cases.read');
    const urgent = await report('harass', 'GH');
    const ghana = await admin('country', 'GH');
    const logger = recordingLogger();
    const failing: UrgentEventRedis = {
      publish: () => Promise.reject(new Error('redis down')),
      close: () => undefined,
    };
    await createReportsUrgentNotify({
      redis: () => failing,
      run: { onlyReports: [urgent.id] },
    }).handle({}, { database: worker, logger });
    expect((await bellsOf(urgent.id)).some((b) => b.admin_id === ghana)).toBe(true);
    expect(logger.lines.some((l) => l.message === 'urgent report frame not published')).toBe(true);
  });

  test('Redis comes from REDIS_URL, or none without it (the bell still rings)', () => {
    const urls: string[] = [];
    const fake: UrgentEventRedis = { publish: () => Promise.resolve(1), close: () => undefined };
    const connect = (url: string) => (urls.push(url), fake);
    expect(urgentRedisFromEnv({ REDIS_URL: ' redis://cache:6379 ' }, connect)).toBe(fake);
    expect(urgentRedisFromEnv({ REDIS_URL: ' ' }, connect)).toBeNull();
    expect(urgentRedisFromEnv({}, connect)).toBeNull();
    expect(urls).toEqual(['redis://cache:6379']);
  });
});
