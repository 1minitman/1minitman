import {
  scopesCover,
  tabAllows,
  type AnalyticsReportTab,
  type GrantScope,
} from '@1minitman/contracts';
import { scheduleNextRunAt, withWorkerTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

// MOD-18-WRK-02 `exports.scheduled` (P-0956; TRX-731; plan §6; coordinator rulings of 24 Dec
// 2026). Every 15 minutes (`worker_jobs.cron`, migration 0274) each due schedule is run in its own
// transaction:
//   * the file is the saved report's tab and query, read with the schedule creator's
//     `analytics.export` scopes as they stand now; a creator who no longer passes the tab's own
//     check (`tabAllows`, the export route's: Revenue needs a global grant) gets nothing sent;
//   * each recipient must be active and hold `analytics.read` scopes that pass the same check and
//     cover every scope of the file (`scopesCover`); the others are skipped and counted;
//   * every recipient who passes gets an `admin_exports` row of their own (module A34, kind
//     `analytics`, permission `analytics.read`), which `exports.admin.build` writes and rings their
//     console bell for (`export.ready`); there is no e-mail until a staff template exists
//     (GAP-MOD18-25);
//   * the schedule records the run (`last_run_at`, `last_run_status`, `last_export_id`) and its
//     next one (rule 19, the API's own `scheduleNextRunAt`), audited `analytics.schedule.run` as
//     the system with counts only.

/** Schedules run in one tick; the next tick (15 minutes on) takes the rest. */
export const SCHEDULED_RUN_LIMIT = 100;
export const SCHEDULE_RUN_AUDIT = 'analytics.schedule.run';
/** The formats the A34 builder writes (GAP-MOD18-24: XLSX and PDF are refused). */
const BUILDABLE_FORMATS = new Set(['csv']);

/** The check both sides run (the API's export route and this job), pinned by the tests. */
export const scheduledRunChecks = { tabAllows, scopesCover } as const;

export type SkipReason = 'creator_lost_permission' | 'format_unsupported' | 'no_recipient';

export interface ScheduleRunResult {
  status: 'sent' | 'failed';
  sent: number;
  /** Recipients no longer active admins. */
  skippedInactive: number;
  /** Recipients whose `analytics.read` scopes do not cover the file. */
  skippedScope: number;
  reason: SkipReason | null;
}

export interface ScheduledOutcome {
  ran: number;
  sent: number;
  failed: number;
  errors: number;
}

export interface ScheduledOptions {
  logger: Logger;
  signal?: AbortSignal;
  limit?: number;
  /** Tests only: limit the run to these schedules (the database is shared in CI). */
  onlyIds?: readonly string[];
}

type DueRow = {
  id: string;
  tab: AnalyticsReportTab;
  query: Record<string, unknown>;
  format: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  run_time_local: string;
  run_weekday: number | null;
  run_monthday: number | null;
  timezone: string;
  created_by: string | null;
  recipient_admin_ids: string[];
};

/** The scopes `permission` is held in now by `adminId` (as the API's `adminScopes` reads them). */
const scopesOf = async (tx: Tx, adminId: string, permission: string): Promise<GrantScope[]> => {
  const rows = await tx.execute<{ scope_kind: string; scope_value: string | null }>(sql`
    SELECT DISTINCT scope_kind::text AS scope_kind, scope_value FROM v_admin_effective_permissions
     WHERE admin_id = ${adminId}::uuid AND permission_key = ${permission}
     ORDER BY 1, 2`);
  return rows.map((row) => ({ kind: row.scope_kind, value: row.scope_value }));
};

const activeAdmins = async (tx: Tx, ids: readonly string[]): Promise<Set<string>> => {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM admin_users
     WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) AND status = 'active'`);
  return new Set(rows.map((row) => row.id));
};

/** Runs one claimed schedule in the caller's transaction. */
export const runSchedule = async (tx: Tx, row: DueRow): Promise<ScheduleRunResult> => {
  const result: ScheduleRunResult = {
    status: 'failed',
    sent: 0,
    skippedInactive: 0,
    skippedScope: 0,
    reason: null,
  };
  const exportIds: string[] = [];
  const fileScopes = row.created_by ? await scopesOf(tx, row.created_by, 'analytics.export') : [];
  if (!BUILDABLE_FORMATS.has(row.format)) {
    result.reason = 'format_unsupported';
  } else if (!row.created_by || !tabAllows(row.tab, fileScopes)) {
    result.reason = 'creator_lost_permission';
  } else {
    const recipients = [...new Set(row.recipient_admin_ids)];
    const active = await activeAdmins(tx, recipients);
    const filters = { tab: row.tab, query: row.query, scopes: fileScopes };
    for (const recipient of recipients) {
      if (!active.has(recipient)) {
        result.skippedInactive += 1;
        continue;
      }
      const held = await scopesOf(tx, recipient, 'analytics.read');
      if (!tabAllows(row.tab, held) || !scopesCover(held, fileScopes)) {
        result.skippedScope += 1;
        continue;
      }
      const [queued] = await tx.execute<{ id: string }>(sql`
        INSERT INTO admin_exports (requested_by, permission_key, module, kind, filters, format)
        VALUES (${recipient}::uuid, 'analytics.read', 'A34', 'analytics',
                ${JSON.stringify(filters)}::jsonb, ${row.format})
        RETURNING id::text AS id`);
      if (!queued) throw new Error('admin_exports insert returned no row');
      exportIds.push(queued.id);
    }
    result.sent = exportIds.length;
    if (result.sent > 0) result.status = 'sent';
    else result.reason = 'no_recipient';
  }
  await tx.execute(sql`
    UPDATE scheduled_exports
       SET last_run_at = now(), last_run_status = ${result.status},
           last_export_id = ${exportIds[0] ?? null}::uuid,
           next_run_at = ${scheduleNextRunAt(row)}
     WHERE id = ${row.id}::uuid`);
  const after = {
    status: result.status,
    sent: result.sent,
    skipped_inactive: result.skippedInactive,
    skipped_scope: result.skippedScope,
    reason: result.reason,
  };
  await tx.execute(sql`
    INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
    VALUES ('system', ${SCHEDULE_RUN_AUDIT}, 'scheduled_export', ${row.id},
            NULL, ${JSON.stringify(after)}::jsonb)`);
  return result;
};

/**
 * One tick: each due, active schedule (`next_run_at` ≤ now) is claimed (`SKIP LOCKED`, so two ticks
 * never take the same one) and run in its own transaction. An error leaves that schedule as it was
 * for the next tick and goes on with the others.
 */
export const runScheduledExports = async (
  database: Database,
  options: ScheduledOptions,
): Promise<ScheduledOutcome> => {
  const outcome: ScheduledOutcome = { ran: 0, sent: 0, failed: 0, errors: 0 };
  const skipped: string[] = [];
  const limit = options.limit ?? SCHEDULED_RUN_LIMIT;
  while (outcome.ran + outcome.errors < limit && !options.signal?.aborted) {
    let taken: string | null = null;
    try {
      const result = await withWorkerTx(database, async (tx) => {
        const [row] = await tx.execute<DueRow>(sql`
          SELECT s.id::text AS id, r.tab, r.query, s.format, s.frequency,
                 to_char(s.run_time_local, 'HH24:MI') AS run_time_local, s.run_weekday,
                 s.run_monthday, s.timezone, s.created_by::text AS created_by,
                 s.recipient_admin_ids::text[] AS recipient_admin_ids
            FROM scheduled_exports s
            JOIN analytics_saved_reports r ON r.id = s.report_id
           WHERE s.is_active AND s.next_run_at <= now()
             AND NOT (s.id = ANY(${`{${skipped.join(',')}}`}::uuid[]))
             ${options.onlyIds ? sql`AND s.id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])` : sql``}
           ORDER BY s.next_run_at, s.id
           LIMIT 1
             FOR UPDATE OF s SKIP LOCKED`);
        if (!row) return null;
        taken = row.id;
        return runSchedule(tx, row);
      });
      if (result === null) break;
      outcome.ran += 1;
      if (result.status === 'sent') outcome.sent += 1;
      else outcome.failed += 1;
      options.logger.info('scheduled export run', {
        schedule_id: taken,
        status: result.status,
        sent: result.sent,
        skipped_inactive: result.skippedInactive,
        skipped_scope: result.skippedScope,
        reason: result.reason,
      });
    } catch (error) {
      if (taken === null) throw error;
      skipped.push(taken);
      outcome.errors += 1;
      options.logger.error('scheduled export failed', {
        schedule_id: taken,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return outcome;
};

export const exportsScheduled = defineJob({
  name: 'exports.scheduled',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await runScheduledExports(database, { logger, ...(signal ? { signal } : {}) });
    logger.info('scheduled exports tick', { ...outcome });
  },
});
