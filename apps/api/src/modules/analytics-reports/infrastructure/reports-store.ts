import {
  ANALYTICS_REPORT_QUERY_SCHEMAS,
  fieldErrorsFromIssues,
  type AnalyticsReportTab,
} from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { adminExports } from '@1minitman/db/schema';
import { EXPORT_COLUMNS, withAuditedAdminTx, type QueuedExportRow } from '../../admin-access';
import type { AnalyticsReports, Report, ReportsActor, Schedule } from '../application/reports';
import { tabAllows } from '../domain/tab-access';

// A34 saved reports and scheduled exports on PostgreSQL (MOD-18-API-05, P-0955). Writes are one
// audited admin transaction each; reads run on the admin pool. Rule 11 is the tab's strict query
// schema; rule 18 checks each recipient is an active admin user; rule 19 is the frequency's day
// and `next_run_at`, computed here in the schedule's time zone; rule 20 audits each schedule a
// report's deletion takes with it (the FK cascades).

const rows = async <T>(tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as T[];
const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const sqlStateOf = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
};
const notFound = (): never => {
  throw new ProblemError('not_found');
};
const invalid = (path: string, message: string): never => {
  throw new ProblemError('validation', { errors: [{ path, code: 'not_allowed', message }] });
};

/** Rule 11: the tab's filters and nothing else (no member id can be saved). */
const checkQuery = (tab: AnalyticsReportTab, query: Record<string, unknown>) => {
  const parsed = ANALYTICS_REPORT_QUERY_SCHEMAS[tab].safeParse(query);
  if (!parsed.success) {
    throw new ProblemError('validation', {
      errors: fieldErrorsFromIssues(parsed.error.issues, 'query'),
    });
  }
};

const REPORT = (adminId: string) => sql`
  SELECT r.id::text AS id, r.owner_admin_id::text AS owner_admin_id, r.name, r.tab, r.query,
         r.shared_role_id::text AS shared_role_id, (r.owner_admin_id = ${adminId}::uuid) AS mine,
         ${iso(sql`r.created_at`)} AS created_at, ${iso(sql`r.updated_at`)} AS updated_at,
         ${iso(sql`r.last_opened_at`)} AS last_opened_at
    FROM analytics_saved_reports r`;
/** The admin's own reports, and those shared with a role they hold. */
const VISIBLE = (adminId: string) => sql`
  (r.owner_admin_id = ${adminId}::uuid
   OR r.shared_role_id IN (SELECT role_id FROM admin_user_roles WHERE admin_id = ${adminId}::uuid))`;

type ScheduleRow = Omit<Schedule, 'run_time_local'> & { run_time_local: string };
const SCHEDULE = sql`
  SELECT id::text AS id, report_id::text AS report_id, frequency, format,
         recipient_admin_ids::text[] AS recipient_admin_ids,
         to_char(run_time_local, 'HH24:MI') AS run_time_local, run_weekday, run_monthday, timezone,
         ${iso(sql`next_run_at`)} AS next_run_at, ${iso(sql`last_run_at`)} AS last_run_at,
         last_run_status, last_export_id::text AS last_export_id, is_active,
         created_by::text AS created_by, ${iso(sql`created_at`)} AS created_at
    FROM scheduled_exports`;
const loadSchedule = async (tx: Tx | Database['db'], id: string, lock = false) => {
  const [row] = await rows<ScheduleRow>(
    tx,
    sql`${SCHEDULE} WHERE id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return row ?? notFound();
};

interface Calendar {
  frequency: 'daily' | 'weekly' | 'monthly';
  run_time_local: string;
  run_weekday: number | null;
  run_monthday: number | null;
  timezone: string;
}

/**
 * Rule 19: the next run after now, at `run_time_local` in `timezone` (a wall-clock time, so a
 * DST change moves the instant, not the hour): today or tomorrow (daily), the next `run_weekday`
 * (weekly, 1 = Monday), or the next `run_monthday` (monthly, 1–28, so every month has it).
 */
const nextRunAt = (c: Calendar): SQL => {
  const local = sql`(now() AT TIME ZONE ${c.timezone})`;
  const today = sql`(${local})::date`;
  const at = (day: SQL) => sql`(${day} + ${c.run_time_local}::time)`;
  const first =
    c.frequency === 'daily'
      ? at(today)
      : c.frequency === 'weekly'
        ? at(
            sql`(${today} + ((${c.run_weekday}::int - extract(isodow FROM ${today})::int + 7) % 7))`,
          )
        : at(sql`(date_trunc('month', ${today})::date + (${c.run_monthday}::int - 1))`);
  const step =
    c.frequency === 'daily'
      ? sql`interval '1 day'`
      : c.frequency === 'weekly'
        ? sql`interval '7 days'`
        : sql`interval '1 month'`;
  return sql`(CASE WHEN ${first} > ${local} THEN ${first} ELSE ${first} + ${step} END) AT TIME ZONE ${c.timezone}`;
};

/** Rules 18 and 19: active admin recipients, the frequency's day, a real time zone. */
const checkSchedule = async (tx: Tx, c: Calendar, recipients: readonly string[]) => {
  if (c.frequency === 'weekly' && c.run_weekday === null) {
    invalid('run_weekday', 'A weekly schedule needs a weekday.');
  }
  if (c.frequency === 'monthly' && c.run_monthday === null) {
    invalid('run_monthday', 'A monthly schedule needs a day of the month.');
  }
  const [zone] = await rows<{ ok: boolean }>(
    tx,
    sql`SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = ${c.timezone}) AS ok`,
  );
  if (!zone?.ok) invalid('timezone', 'Not a time zone.');
  const unique = [...new Set(recipients)];
  const [active] = await rows<{ n: string }>(
    tx,
    sql`SELECT count(*) AS n FROM admin_users
         WHERE id = ANY(${`{${unique.join(',')}}`}::uuid[]) AND status = 'active'`,
  );
  if (Number(active?.n ?? 0) !== unique.length) {
    invalid('recipient_admin_ids', 'Every recipient must be an active admin user.');
  }
  return unique;
};

const SCHEDULE_PLAIN = [
  'id',
  'report_id',
  'frequency',
  'format',
  'recipient_admin_ids',
  'run_time_local',
  'run_weekday',
  'run_monthday',
  'timezone',
  'next_run_at',
  'is_active',
] as const;
const REPORT_PLAIN = ['id', 'tab', 'shared_role_id', 'owner_admin_id'] as const;

export const postgresAnalyticsReports = (database: Database): AnalyticsReports => {
  const db = database.db;
  type AuditFn = Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1];
  const audited = async <T>(actor: ReportsActor, fn: (tx: Tx, audit: AuditFn) => Promise<T>) => {
    try {
      return await withAuditedAdminTx(database, actor.context, fn);
    } catch (error) {
      if (sqlStateOf(error) === '23505') throw new ProblemError('duplicate');
      throw error;
    }
  };
  const ownReport = async (tx: Tx, adminId: string, id: string): Promise<Report> => {
    const [row] = await rows<Report>(
      tx,
      sql`${REPORT(adminId)} WHERE r.id = ${id}::uuid AND r.owner_admin_id = ${adminId}::uuid
          FOR UPDATE`,
    );
    return row ?? notFound();
  };
  const roleExists = async (tx: Tx, roleId: string | null | undefined) => {
    if (!roleId) return;
    const [row] = await rows<{ ok: boolean }>(
      tx,
      sql`SELECT EXISTS (SELECT 1 FROM admin_roles WHERE id = ${roleId}::uuid) AS ok`,
    );
    if (!row?.ok) invalid('shared_role_id', 'Not a role.');
  };
  const calendarOf = (s: {
    frequency: Calendar['frequency'];
    run_time_local: string;
    run_weekday?: number | null | undefined;
    run_monthday?: number | null | undefined;
    timezone: string;
  }): Calendar => ({
    frequency: s.frequency,
    run_time_local: s.run_time_local,
    // A day the frequency does not use is not kept.
    run_weekday: s.frequency === 'weekly' ? (s.run_weekday ?? null) : null,
    run_monthday: s.frequency === 'monthly' ? (s.run_monthday ?? null) : null,
    timezone: s.timezone,
  });

  return {
    reports: (adminId) =>
      rows<Report>(
        db,
        sql`${REPORT(adminId)} WHERE ${VISIBLE(adminId)} ORDER BY r.created_at DESC, r.id DESC`,
      ),

    openReport: async (adminId, id) => {
      const [visible] = await rows<{ id: string }>(
        db,
        sql`UPDATE analytics_saved_reports r SET last_opened_at = now()
             WHERE r.id = ${id}::uuid AND ${VISIBLE(adminId)} RETURNING r.id::text AS id`,
      );
      if (!visible) notFound();
      const [row] = await rows<Report>(db, sql`${REPORT(adminId)} WHERE r.id = ${id}::uuid`);
      return row!;
    },

    createReport: (actor, input) =>
      audited(actor, async (tx, audit) => {
        checkQuery(input.tab, input.query);
        await roleExists(tx, input.shared_role_id);
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO analytics_saved_reports (owner_admin_id, name, tab, query, shared_role_id)
              VALUES (${actor.adminId}::uuid, ${input.name}, ${input.tab},
                      ${JSON.stringify(input.query)}::jsonb, ${input.shared_role_id ?? null})
              RETURNING id::text AS id`,
        );
        const [after] = await rows<Report>(
          tx,
          sql`${REPORT(actor.adminId)} WHERE r.id = ${made!.id}::uuid`,
        );
        await audit({
          action: 'analytics.report.create',
          targetType: 'analytics_report',
          targetId: after!.id,
          before: null,
          after: after!,
          plain: REPORT_PLAIN,
        });
        return after!;
      }),

    updateReport: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const before = await ownReport(tx, actor.adminId, id);
        if (input.query !== undefined) checkQuery(before.tab, input.query);
        await roleExists(tx, input.shared_role_id);
        const set: SQL[] = [sql`updated_at = now()`];
        if (input.name !== undefined) set.push(sql`name = ${input.name}`);
        if (input.query !== undefined) set.push(sql`query = ${JSON.stringify(input.query)}::jsonb`);
        if (input.shared_role_id !== undefined)
          set.push(sql`shared_role_id = ${input.shared_role_id}`);
        await tx.execute(
          sql`UPDATE analytics_saved_reports SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
        );
        const [after] = await rows<Report>(
          tx,
          sql`${REPORT(actor.adminId)} WHERE r.id = ${id}::uuid`,
        );
        await audit({
          action: 'analytics.report.update',
          targetType: 'analytics_report',
          targetId: id,
          before,
          after: after!,
          plain: REPORT_PLAIN,
        });
        return after!;
      }),

    deleteReport: (actor, id) =>
      audited(actor, async (tx, audit) => {
        const before = await ownReport(tx, actor.adminId, id);
        const going = await rows<ScheduleRow>(
          tx,
          sql`${SCHEDULE} WHERE report_id = ${id}::uuid FOR UPDATE`,
        );
        await tx.execute(sql`DELETE FROM analytics_saved_reports WHERE id = ${id}::uuid`);
        // Rule 20: the cascade takes the schedules; each is audited as deleted with the report.
        for (const schedule of going) {
          await audit({
            action: 'analytics.schedule.delete',
            targetType: 'analytics_schedule',
            targetId: schedule.id,
            before: schedule,
            after: null,
            plain: SCHEDULE_PLAIN,
          });
        }
        await audit({
          action: 'analytics.report.delete',
          targetType: 'analytics_report',
          targetId: id,
          before,
          after: null,
          plain: REPORT_PLAIN,
        });
      }),

    schedules: (reportId) =>
      rows<ScheduleRow>(
        db,
        sql`${SCHEDULE} ${reportId ? sql`WHERE report_id = ${reportId}::uuid` : sql``}
            ORDER BY next_run_at, id`,
      ),

    createSchedule: (actor, input) =>
      audited(actor, async (tx, audit) => {
        const [report] = await rows<{ id: string }>(
          tx,
          sql`SELECT id::text AS id FROM analytics_saved_reports WHERE id = ${input.report_id}::uuid`,
        );
        if (!report) notFound();
        const calendar = calendarOf(input);
        const recipients = await checkSchedule(tx, calendar, input.recipient_admin_ids);
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO scheduled_exports (report_id, frequency, format, recipient_admin_ids,
                                             next_run_at, run_time_local, run_weekday, run_monthday,
                                             timezone, created_by)
              VALUES (${input.report_id}::uuid, ${calendar.frequency}, ${input.format},
                      ${`{${recipients.join(',')}}`}::uuid[], ${nextRunAt(calendar)},
                      ${calendar.run_time_local}::time, ${calendar.run_weekday},
                      ${calendar.run_monthday}, ${calendar.timezone}, ${actor.adminId}::uuid)
              RETURNING id::text AS id`,
        );
        const after = await loadSchedule(tx, made!.id);
        await audit({
          action: 'analytics.schedule.create',
          targetType: 'analytics_schedule',
          targetId: after.id,
          before: null,
          after,
          plain: SCHEDULE_PLAIN,
        });
        return after;
      }),

    updateSchedule: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const before = await loadSchedule(tx, id, true);
        const calendar = calendarOf({
          frequency: input.frequency ?? before.frequency,
          run_time_local: input.run_time_local ?? before.run_time_local,
          run_weekday: input.run_weekday === undefined ? before.run_weekday : input.run_weekday,
          run_monthday: input.run_monthday === undefined ? before.run_monthday : input.run_monthday,
          timezone: input.timezone ?? before.timezone,
        });
        const recipients = await checkSchedule(
          tx,
          calendar,
          input.recipient_admin_ids ?? before.recipient_admin_ids,
        );
        await tx.execute(sql`
          UPDATE scheduled_exports
             SET frequency = ${calendar.frequency}, format = ${input.format ?? before.format},
                 recipient_admin_ids = ${`{${recipients.join(',')}}`}::uuid[],
                 run_time_local = ${calendar.run_time_local}::time,
                 run_weekday = ${calendar.run_weekday}, run_monthday = ${calendar.run_monthday},
                 timezone = ${calendar.timezone}, next_run_at = ${nextRunAt(calendar)},
                 is_active = ${input.is_active ?? before.is_active}
           WHERE id = ${id}::uuid`);
        const after = await loadSchedule(tx, id);
        await audit({
          action: 'analytics.schedule.update',
          targetType: 'analytics_schedule',
          targetId: id,
          before,
          after,
          plain: SCHEDULE_PLAIN,
        });
        return after;
      }),

    deleteSchedule: (actor, id) =>
      audited(actor, async (tx, audit) => {
        const before = await loadSchedule(tx, id, true);
        await tx.execute(sql`DELETE FROM scheduled_exports WHERE id = ${id}::uuid`);
        await audit({
          action: 'analytics.schedule.delete',
          targetType: 'analytics_schedule',
          targetId: id,
          before,
          after: null,
          plain: SCHEDULE_PLAIN,
        });
      }),

    // P-0965: a tab's CSV, built by `exports.admin.build`'s A34 plan.
    queueExport: (actor, scopes, input) =>
      audited(actor, async (tx, audit) => {
        checkQuery(input.tab, input.query);
        // The tab's console read decides (TAB_ACCESS): Revenue's figures are global-only.
        if (!tabAllows(input.tab, scopes)) {
          throw new ProblemError('permission', {
            permission: 'analytics.export',
            detail: 'This tab is read in global scope only.',
          });
        }
        const filters = {
          tab: input.tab,
          query: input.query,
          scopes: scopes.map((s) => ({ kind: s.kind, value: s.value })),
        };
        const [row] = await tx
          .insert(adminExports)
          .values({
            requestedBy: actor.adminId,
            permissionKey: 'analytics.export',
            module: 'A34',
            kind: 'analytics',
            filters,
            format: input.format,
          })
          .returning(EXPORT_COLUMNS);
        if (!row) throw new Error('admin_exports insert returned no row');
        const after = { tab: input.tab, format: input.format, scopes: filters.scopes.length };
        await audit({
          action: 'analytics.export.request',
          targetType: 'admin_export',
          targetId: row.id,
          before: null,
          after,
          plain: Object.keys(after),
        });
        return row as QueuedExportRow;
      }),
  };
};
