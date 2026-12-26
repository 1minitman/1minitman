import { ADMIN_NOTICE_LINKS, EventTypeSchema, TimestampSchema } from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { readWholeSetting, type WholeSetting } from '../config/settings';
import {
  jobFailedKey,
  postgresFailureNotifier,
  type FailureNotifier,
} from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { raiseStuckItems } from '../platform/stuck-items';
import { ADMIN_EVENT_TIMEOUT_MS, adminChannel } from '../realtime/admin-events';

// MOD-09 rule 2 (P-0651, TRX-432): `reports.urgent_notify`, every minute (migration 0202). A report
// whose reason must reach a human within the hour (`report_reasons.human_within_1h`: harassment,
// a minor) rings the safety desk's bell. The report row is the outbox (coordinator, 17 Dec 2026):
// each run takes the urgent, unresolved reports with no bell yet, oldest first, in bounded batches,
// so a worker outage of any length drops none. The bell goes to every active admin whose cases.read
// scope covers the report's case, by safety-cases' rule 15 (global; the case's country; the report
// queue while unclaimed or claimed by them; their own claim; a city scope covers no case). A
// global holder covers every case, so there is no separate global fallback (coordinator, 17 Dec
// 2026): when no one covers a report, the report is logged and left for the next run.
// One bell per admin and report (dedupe_key `urgent-report:{id}`), so a retry rings nobody twice.
// The frame on each admin's stream goes after the commit, and carries the ref and the link only:
// never the reporter, the reported member or the reason (rule 1; TRX-116).

export const REPORTS_URGENT_NOTIFY_JOB = 'reports.urgent_notify';
export const URGENT_REPORT_NOTICE_TYPE = 'report.urgent';
export const URGENT_REPORT_EVENT = 'report.urgent';
export const URGENT_REPORT_BATCH = 100;
/** The permission whose holders are told. Production passes this and nothing else. */
export const URGENT_REPORT_PERMISSION = 'cases.read';

/**
 * P-1086 (TRX-862; coordinator ruling, 26 Dec 2026): an urgent report no admin could be told of for
 * this long raises `job.failed` once (`reports.unbelled_alert_minutes`, migration 0320).
 */
export const UNBELLED_ALERT_MINUTES: WholeSetting = {
  key: 'reports.unbelled_alert_minutes',
  fallback: 15,
  min: 1,
  max: 1440,
};

export const urgentReportDedupeKey = (reportId: string) => `urgent-report:${reportId}`;
export const urgentReportLink = (caseId: string | null) =>
  caseId ? ADMIN_NOTICE_LINKS.case(caseId) : ADMIN_NOTICE_LINKS.reports();

/** The admin stream message, as the API hub publishes one (`permission: null`: this admin only). */
export const urgentReportMessage = (
  notice: { reportId: string; publicRef: string; link: string },
  at: Date,
) =>
  JSON.stringify({
    type: EventTypeSchema.parse(URGENT_REPORT_EVENT),
    data: { report_id: notice.reportId, public_ref: notice.publicRef, link: notice.link },
    permission: null,
    at: TimestampSchema.parse(at.toISOString()),
  });

/** The part of Bun's `RedisClient` the frames need. */
export interface UrgentEventRedis {
  publish(channel: string, message: string): Promise<unknown>;
  close(): void;
}

interface Belled {
  reportId: string;
  publicRef: string;
  link: string;
  admins: string[];
}

export interface UrgentNotifyOutcome {
  reports: number;
  bells: number;
  unbelled: number;
  framesFailed: number;
}

export interface UrgentNotifyOptions {
  logger: Logger;
  batchSize?: number;
  now?: () => Date;
  timeoutMs?: number;
  /** Tests only: limit the run to these reports, as the suites share one database. */
  onlyReports?: string[];
  /**
   * Tests only: another permission than cases.read, so "nobody covers it" can be shown on a
   * shared database. The job's wiring (`createReportsUrgentNotify`) cannot pass it.
   */
  permission?: string;
  /** P-1086: `job.failed` for a report left unbelled; absent, none is written (the job passes it). */
  notifier?: FailureNotifier;
}

const within = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`publish timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const uuids = (ids: readonly string[]) => `{${ids.join(',')}}`;

export const notifyUrgentReports = async (
  database: Database,
  redis: UrgentEventRedis | null,
  options: UrgentNotifyOptions,
): Promise<UrgentNotifyOutcome> => {
  const outcome: UrgentNotifyOutcome = { reports: 0, bells: 0, unbelled: 0, framesFailed: 0 };
  const skipped: string[] = [];
  const limit = options.batchSize ?? URGENT_REPORT_BATCH;
  const permission = options.permission ?? URGENT_REPORT_PERMISSION;
  for (;;) {
    const belled = await withWorkerTx(database, async (tx) => {
      const only = options.onlyReports
        ? sql`AND r.id = ANY(${uuids(options.onlyReports)}::uuid[])`
        : sql``;
      const skip = skipped.length ? sql`AND r.id <> ALL(${uuids(skipped)}::uuid[])` : sql``;
      const rows = await tx.execute<{ id: string; public_ref: string; case_id: string | null }>(sql`
        SELECT r.id::text AS id, r.public_ref, r.case_id::text AS case_id
          FROM reports r
          JOIN report_reasons rr ON rr.key = r.reason_key AND rr.human_within_1h
         WHERE r.status IN ('open', 'triaged', 'in_review')
           AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                            WHERE n.dedupe_key = 'urgent-report:' || r.id::text)
           ${only} ${skip}
         ORDER BY r.created_at, r.id
         LIMIT ${limit}
           FOR UPDATE OF r SKIP LOCKED`);
      const done: Belled[] = [];
      for (const row of rows) {
        // Rule 15's scope on the report's case (a global scope covers every case).
        const admins = await tx.execute<{ admin_id: string }>(sql`
          SELECT DISTINCT p.admin_id::text AS admin_id
            FROM v_admin_effective_permissions p
            -- A report with no case reaches the global holders only.
            LEFT JOIN moderation_cases c ON c.id = ${row.case_id}::uuid
           WHERE p.permission_key = ${permission}
             AND (p.scope_kind = 'global'
                  OR (p.scope_kind = 'country' AND p.scope_value = c.country::text)
                  OR (p.scope_kind = 'queue' AND p.scope_value = c.kind::text
                      AND (c.claimed_by IS NULL OR c.claimed_by = p.admin_id))
                  OR (p.scope_kind = 'own' AND c.claimed_by = p.admin_id))`);
        if (admins.length === 0) {
          skipped.push(row.id);
          outcome.unbelled += 1;
          // The ref only: never a member, a reason or a body (rule 1).
          options.logger.error('urgent report has no admin to notify; retried next run', {
            report: row.public_ref,
          });
          continue;
        }
        const link = urgentReportLink(row.case_id);
        const rung = await tx.execute<{ admin_id: string }>(sql`
          INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
          SELECT a, ${URGENT_REPORT_NOTICE_TYPE}, 1, ${`Urgent report ${row.public_ref}`}, ${link},
                 ${urgentReportDedupeKey(row.id)}
            FROM unnest(${uuids(admins.map((a) => a.admin_id))}::uuid[]) AS a
          ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
          RETURNING admin_id::text AS admin_id`);
        done.push({
          reportId: row.id,
          publicRef: row.public_ref,
          link,
          admins: rung.map((r) => r.admin_id),
        });
      }
      return { done, fetched: rows.length };
    });
    // After the commit: the bell is the record; a frame that fails is logged, and the console
    // polls the bell anyway.
    for (const notice of belled.done) {
      outcome.reports += 1;
      outcome.bells += notice.admins.length;
      if (!redis) continue;
      const results = await Promise.allSettled(
        notice.admins.map((adminId) =>
          within(
            redis.publish(
              adminChannel(adminId),
              urgentReportMessage(notice, (options.now ?? (() => new Date()))()),
            ),
            options.timeoutMs ?? ADMIN_EVENT_TIMEOUT_MS,
          ),
        ),
      );
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed > 0) {
        outcome.framesFailed += failed;
        options.logger.warn('urgent report frame not published', {
          report: notice.publicRef,
          failed,
        });
      }
    }
    if (belled.fetched < limit) break;
  }
  // P-1086 (TRX-862; P-1082 #12): a report nobody could be told of, older than
  // `reports.unbelled_alert_minutes`, raises `job.failed` by the report's id, once. It is still
  // taken again on every run.
  if (options.notifier && skipped.length > 0) {
    const minutes = await readWholeSetting(database, UNBELLED_ALERT_MINUTES);
    const stuck = await database.sql<{ id: string }[]>`
      SELECT r.id::text AS id FROM reports r
       WHERE r.id = ANY(${uuids(skipped)}::uuid[])
         AND r.created_at <= now() - make_interval(mins => ${minutes}::int)
         AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                          WHERE n.dedupe_key = ${jobFailedKey(REPORTS_URGENT_NOTIFY_JOB, '')} || r.id::text)
       ORDER BY r.created_at, r.id`;
    await raiseStuckItems(
      options.notifier,
      REPORTS_URGENT_NOTIFY_JOB,
      stuck.map((row) => row.id),
      options.logger,
    );
  }
  return outcome;
};

/** From `REDIS_URL`, or null without it (local runs): the bell still rings, no frame goes. */
export const urgentRedisFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => UrgentEventRedis = (url) => new RedisClient(url),
): UrgentEventRedis | null => {
  const url = env.REDIS_URL?.trim();
  return url ? connect(url) : null;
};

export const createReportsUrgentNotify = (deps: {
  redis: () => UrgentEventRedis | null;
  run?: Pick<UrgentNotifyOptions, 'batchSize' | 'onlyReports' | 'now'>;
}) =>
  defineJob({
    name: REPORTS_URGENT_NOTIFY_JOB,
    async handle(_payload, { database, logger }) {
      const redis = deps.redis();
      try {
        const outcome = await notifyUrgentReports(database, redis, {
          ...deps.run,
          logger,
          notifier: postgresFailureNotifier(database),
        });
        logger.info('urgent reports notified', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const reportsUrgentNotify = createReportsUrgentNotify({
  redis: () => urgentRedisFromEnv(process.env),
});
