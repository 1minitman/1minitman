import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import {
  enqueueNotification,
  raiseEscalation,
  readEscalationRow,
  withWorkerTx,
  type Database,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { postgresFailureNotifier, type FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { raiseStuckItems } from '../platform/stuck-items';
import { adminEventsFromProcess, type AdminEvents } from '../realtime/admin-events';

// MOD-13-WRK-02 (P-0564; MOD-13 plan §4.2, rules 9–11; TRX-349): `checkin.due` and
// `checkin.escalate`, every minute (0141). Both are idempotent per check-in: a row is claimed
// with FOR UPDATE SKIP LOCKED and moved out of the state the job selects in the same transaction
// as everything it writes, so a second run (or a second worker) finds nothing to do; the
// notification and the desk rows carry dedupe keys besides. No phone number, token or location
// is read or logged here (rule 28): the logs carry counts only.
//
// The trusted-contact alert of rule 11 is a `missed_checkin` row in `trusted_contact_messages`
// per active contact (MOD-13-API-05, P-0568), which the sender job (MOD-13-WRK-03) sends; the
// share link of rule 16 joins it with MOD-13-API-06. The desk's live `escalation.created` event goes with MOD-13-API-09 (coordinator);
// until then A15 sees the escalation on its next read, and each holder of `safety.escalations`
// gets an `admin_notifications` row now.

/** Check-ins handled per transaction. */
export const CHECKIN_BATCH_SIZE = 200;

/** N25 "Safety check-in due" [DD §1]: push, category `security` (bypasses quiet hours). */
export const CHECKIN_DUE_TEMPLATE = 'N25';

/** The console permission whose holders work A15 (ADM A15). */
export const ESCALATION_PERMISSION = 'safety.escalations';
export const ESCALATION_NOTICE_TYPE = 'safety.escalation_created';
/** P-1086 (TRX-862): a missed check-in that could not be escalated, told to the desk at once. */
export const CHECKIN_NOT_ESCALATED_TYPE = 'safety.checkin_not_escalated';
export const CHECKIN_ESCALATE_JOB = 'checkin.escalate';

export interface CheckinJobOptions {
  logger: Logger;
  now?: Date;
  /** Tests only: touch these check-ins alone (the database is shared in CI). */
  onlyIds?: readonly string[];
  /** Tests only: rows per transaction (default CHECKIN_BATCH_SIZE). */
  batchSize?: number;
  /** `escalation.created` after each batch commits (P-0587); null or absent: none is sent. */
  events?: Pick<AdminEvents, 'escalationCreated'> | null;
  /**
   * P-1086 (TRX-862): `job.failed` for a check-in that could not be escalated. The job passes the
   * console's notifier; absent, no alert is written (the failure is still logged).
   */
  notifier?: FailureNotifier | null;
}

const scopeOf = (options: CheckinJobOptions): SQL =>
  options.onlyIds ? sql`AND c.id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])` : sql``;

/**
 * `checkin.due` (rule 9; plan §4.2): every live check-in at its `due_at` becomes `due`, and the
 * member gets N25 in the same transaction (the outbox), once per check-in and due time.
 */
export const markCheckinsDue = async (
  database: Database,
  options: CheckinJobOptions,
): Promise<{ due: number }> => {
  const at = (options.now ?? new Date()).toISOString();
  let due = 0;
  for (;;) {
    const batch = await withWorkerTx(database, async (tx) => {
      const rows = await tx.execute<{
        id: string;
        user_id: string;
        meetup_id: string;
        due: string;
      }>(sql`
        SELECT c.id::text AS id, c.user_id::text AS user_id, c.meetup_id::text AS meetup_id,
               to_char(c.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS due
          FROM safety_checkins c
         WHERE c.status IN ('scheduled', 'snoozed') AND c.responded_at IS NULL
           AND c.due_at <= ${at}::timestamptz ${scopeOf(options)}
         ORDER BY c.due_at, c.id
         LIMIT ${options.batchSize ?? CHECKIN_BATCH_SIZE}
           FOR UPDATE SKIP LOCKED`);
      for (const row of rows) {
        await tx.execute(sql`UPDATE safety_checkins SET status = 'due' WHERE id = ${row.id}::uuid`);
        await enqueueNotification(tx, {
          templateCode: CHECKIN_DUE_TEMPLATE,
          recipient: { kind: 'member', userId: row.user_id },
          params: { meetup_id: row.meetup_id },
          // A snooze moves due_at, so the next due time sends again; a rerun never does.
          dedupeKey: `checkin.due:${row.id}:${row.due}`,
        });
        due += 1;
      }
      return rows.length;
    });
    if (batch < (options.batchSize ?? CHECKIN_BATCH_SIZE)) break;
  }
  return { due };
};

/**
 * `checkin.escalate` (rule 11; plan §4.2): every live check-in past `respond_by` with no answer, in
 * one transaction: `alerted` with `alert_sent_at`, a `missed_checkin` escalation through
 * `raise_escalation()` (0161: merged into the member's open one for that meet-up), and one
 * `admin_notifications` row per active holder of `safety.escalations` (deduplicated per
 * escalation), and one `missed_checkin` message per active trusted contact (P-0568).
 */
export const escalateMissedCheckins = async (
  database: Database,
  options: CheckinJobOptions,
): Promise<{ escalated: number; noticed: number; contacted: number; failed: number }> => {
  const at = (options.now ?? new Date()).toISOString();
  let escalated = 0;
  let noticed = 0;
  let contacted = 0;
  // A row that cannot be escalated is left live for the next run and skipped for the rest of this
  // one; it never fails the batch (review of #555: one bad row must not hold every other alert).
  const failedIds: string[] = [];
  for (;;) {
    // The rows that failed in this batch, alerted once the batch has committed.
    const failedNow: { id: string; meetup_id: string }[] = [];
    // Escalations this batch created; announced once it has committed (an event never names a
    // rolled-back escalation). A savepoint that fails takes its id back out.
    const createdIds: string[] = [];
    const batch = await withWorkerTx(database, async (tx) => {
      const skip = failedIds.length
        ? sql`AND c.id <> ALL(${`{${failedIds.join(',')}}`}::uuid[])`
        : sql``;
      // idx_checkins_due: (respond_by) WHERE status IN ('scheduled', 'due', 'snoozed').
      const rows = await tx.execute<{ id: string; user_id: string; meetup_id: string }>(sql`
        SELECT c.id::text AS id, c.user_id::text AS user_id, c.meetup_id::text AS meetup_id
          FROM safety_checkins c
         WHERE c.status IN ('scheduled', 'due', 'snoozed') AND c.responded_at IS NULL
           AND c.respond_by < ${at}::timestamptz ${scopeOf(options)} ${skip}
         ORDER BY c.respond_by, c.id
         LIMIT ${options.batchSize ?? CHECKIN_BATCH_SIZE}
           FOR UPDATE SKIP LOCKED`);
      for (const row of rows) {
        const rowCreatedFrom = createdIds.length;
        try {
          // Each check-in in its own savepoint: a failure undoes that row's writes only.
          noticed += await tx.transaction(async (one) => {
            await one.execute(sql`
              UPDATE safety_checkins SET status = 'alerted', alert_sent_at = ${at}::timestamptz
               WHERE id = ${row.id}::uuid`);
            const raised = await raiseEscalation(one, {
              userId: row.user_id,
              kind: 'missed_checkin',
              meetupId: row.meetup_id,
              checkinId: row.id,
            });
            if (!raised.ok)
              throw new Error(`missed check-in escalation refused: ${raised.refusal}`);
            if (raised.value.created) createdIds.push(raised.value.id);
            const notices = await one.execute<{ admin_id: string }>(sql`
              INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
              SELECT DISTINCT u.id, ${ESCALATION_NOTICE_TYPE}, 1,
                     ${`Missed check-in ${raised.value.publicRef}`},
                     ${ADMIN_NOTICE_LINKS.escalation(raised.value.id)},
                     ${`${ESCALATION_NOTICE_TYPE}:${raised.value.id}`}
                FROM admin_users u
                JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                        AND (ur.expires_at IS NULL OR ur.expires_at > now())
                JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
                JOIN admin_role_permissions rp ON rp.role_id = r.id
                                              AND rp.permission_key = ${ESCALATION_PERMISSION}
               WHERE u.status = 'active'
              ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
              RETURNING admin_id::text AS admin_id`);
            // Rule 11 (P-0568, closes GAP-MOD13-17): one missed_checkin message per active
            // contact of the member (opted in, not removed), queued for the sender job, once per
            // contact and meet-up. A contact who has not replied YES gets nothing (rule 14).
            const queued = await one.execute<{ id: string }>(sql`
              INSERT INTO trusted_contact_messages (trusted_contact_id, meetup_id, direction, kind, channel)
              SELECT t.id, ${row.meetup_id}::uuid, 'outbound', 'missed_checkin',
                     t.channel::text::notif_channel_t
                FROM trusted_contacts t
               WHERE t.user_id = ${row.user_id}::uuid AND t.status = 'active'
                 AND t.removed_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM trusted_contact_messages x
                                  WHERE x.trusted_contact_id = t.id
                                    AND x.meetup_id = ${row.meetup_id}::uuid
                                    AND x.kind = 'missed_checkin')
              RETURNING id::text AS id`);
            if (queued.length > 0) {
              await one.execute(sql`
                UPDATE safety_escalations SET contacts_notified_at = ${at}::timestamptz
                 WHERE id = ${raised.value.id}::uuid AND contacts_notified_at IS NULL`);
            }
            contacted += queued.length;
            return notices.length;
          });
          escalated += 1;
        } catch (error) {
          failedIds.push(row.id);
          failedNow.push({ id: row.id, meetup_id: row.meetup_id });
          createdIds.splice(rowCreatedFrom);
          // The check-in id only: never a phone, a name or a location (rule 28).
          options.logger.error('missed check-in not escalated', {
            checkin_id: row.id,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      return rows.length;
    });
    await announceCreated(database, options, createdIds);
    await alertNotEscalated(database, options, failedNow);
    if (batch < (options.batchSize ?? CHECKIN_BATCH_SIZE)) break;
  }
  return { escalated, noticed, contacted, failed: failedIds.length };
};

/**
 * P-1086 (TRX-862; P-1082 survey #2; coordinator ruling, 26 Dec 2026): a missed check-in that could
 * not be escalated alerts at once, once per check-in, however many runs fail on it: `job.failed`
 * with the check-in's id (dedupe `job.failed:checkin.escalate:<checkin id>`) to the jobs.read
 * holders, and a priority-1 `safety.checkin_not_escalated` notice to every active holder of
 * `safety.escalations` (dedupe per check-in), titled with the meet-up's id only (rule 28: no name,
 * phone or place; a meet-up has no public reference). The check-in stays live and is tried again on
 * every run until it escalates or closes; only the alert is once. A failure to alert is logged by
 * id and never fails the run.
 */
const alertNotEscalated = async (
  database: Database,
  options: CheckinJobOptions,
  failed: readonly { id: string; meetup_id: string }[],
): Promise<void> => {
  if (failed.length === 0) return;
  if (options.notifier) {
    await raiseStuckItems(
      options.notifier,
      CHECKIN_ESCALATE_JOB,
      failed.map((row) => row.id),
      options.logger,
    );
  }
  for (const row of failed) {
    try {
      await withWorkerTx(database, (tx) =>
        tx.execute(sql`
          INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
          SELECT DISTINCT u.id, ${CHECKIN_NOT_ESCALATED_TYPE}, 1,
                 ${`Missed check-in not escalated: meet-up ${row.meetup_id}`},
                 ${ADMIN_NOTICE_LINKS.escalations()}, ${`${CHECKIN_NOT_ESCALATED_TYPE}:${row.id}`}
            FROM admin_users u
            JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                    AND (ur.expires_at IS NULL OR ur.expires_at > now())
            JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
            JOIN admin_role_permissions rp ON rp.role_id = r.id
                                          AND rp.permission_key = ${ESCALATION_PERMISSION}
           WHERE u.status = 'active'
          ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`),
      );
    } catch (error) {
      options.logger.error('missed check-in desk notice not written', {
        checkin_id: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
};

/**
 * `escalation.created` for each escalation a committed batch created (P-0587; plan §4.2: the desk
 * sees a missed check-in within seconds). A failure is logged by id and never fails the run: the
 * notice row is written and the desk refreshes every 30 seconds.
 */
const announceCreated = async (
  database: Database,
  options: CheckinJobOptions,
  ids: readonly string[],
): Promise<void> => {
  const events = options.events;
  if (!events || ids.length === 0) return;
  for (const id of ids) {
    try {
      const found = await withWorkerTx(database, (tx) => readEscalationRow(tx, id));
      if (found) await events.escalationCreated(found.row, found.country, found.cityId);
    } catch (error) {
      options.logger.warn('escalation.created not sent', {
        escalation_id: id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
};

/** `checkin.due`: every minute (`worker_jobs.cron`, migration 0141). */
export const createCheckinDue = (deps: { run?: Pick<CheckinJobOptions, 'onlyIds' | 'now'> } = {}) =>
  defineJob({
    name: 'checkin.due',
    async handle(_payload, { database, logger }) {
      const outcome = await markCheckinsDue(database, { ...deps.run, logger });
      logger.info('check-ins due', { ...outcome });
    },
  });

/** `checkin.escalate`: every minute (`worker_jobs.cron`, migration 0141). */
export const createCheckinEscalate = (
  deps: {
    run?: Pick<CheckinJobOptions, 'onlyIds' | 'now'>;
    /** `escalation.created` (P-0587): a Redis connection per run, closed after; null without it. */
    events?: () => AdminEvents | null;
  } = {},
) =>
  defineJob({
    name: CHECKIN_ESCALATE_JOB,
    async handle(_payload, { database, logger }) {
      const events = (deps.events ?? adminEventsFromProcess)();
      try {
        const outcome = await escalateMissedCheckins(database, {
          ...deps.run,
          logger,
          events,
          notifier: postgresFailureNotifier(database),
        });
        logger.info('missed check-ins escalated', { ...outcome });
      } finally {
        events?.close();
      }
    },
  });

export const checkinDue = createCheckinDue();
export const checkinEscalate = createCheckinEscalate();
