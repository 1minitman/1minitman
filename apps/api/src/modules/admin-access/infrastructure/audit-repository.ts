import { AUDIT_VERIFY_CHAIN_JOB, type AuditFilters } from '@1minitman/contracts';
import { auditLogConditions, likePrefix, type Database } from '@1minitman/db';
import {
  adminAuditChainRuns,
  adminAuditLog,
  adminExports,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import type {
  AuditChainRunRow,
  AuditEntryDetailRow,
  AuditEntryRow,
  AuditLogRepository,
  AuditRange,
  QueuedExportRow,
} from '../application/audit-log';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx } from './audit-writer';
import { EXPORT_COLUMNS } from './exports-repository';

// Database side of the audit log (MOD-01-API-10, rules 39 and 40; TRX-117).

/** `admin_exports.module` and `kind` for an audit export (TRX-117). */
export const AUDIT_EXPORT_MODULE = 'A07';
export const AUDIT_EXPORT_KIND = 'audit_log';
/** `admin_exports.module` and `kind` for the permission matrix export (GAP-MOD01-57, TRX-184). */
export const MATRIX_EXPORT_MODULE = 'A05';
export const MATRIX_EXPORT_KIND = 'role_matrix';

/**
 * `GET /audit`: by `created_at` then the bigint id, newest first by default. Both keys are the
 * primary key of every monthly partition, so a page reads that index inside the pruned range.
 */
export const auditList = defineKeysetList({
  list: 'admin.audit',
  sorts: {
    'created_at:desc': { column: adminAuditLog.createdAt, kind: 'timestamp', direction: 'desc' },
    'created_at:asc': { column: adminAuditLog.createdAt, kind: 'timestamp', direction: 'asc' },
  },
  id: adminAuditLog.id,
  idKind: 'bigint',
});

/** `created_at` as ISO 8601 in UTC with microseconds: a JavaScript Date would drop them. */
const isoMicros = (column: typeof adminAuditLog.createdAt) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const hex = (column: typeof adminAuditLog.prevHash | typeof adminAuditLog.rowHash) =>
  sql<string | null>`encode(${column}, 'hex')`;

const entryColumns = {
  id: sql<string>`(${adminAuditLog.id})::text`,
  createdAt: isoMicros(adminAuditLog.createdAt),
  actorKind: adminAuditLog.actorKind,
  adminId: adminAuditLog.adminId,
  adminDisplayName: adminUsers.displayName,
  sessionId: adminAuditLog.sessionId,
  permissionKey: adminAuditLog.permissionKey,
  action: adminAuditLog.action,
  targetType: adminAuditLog.targetType,
  targetId: adminAuditLog.targetId,
  reason: adminAuditLog.reason,
  approvalId: adminAuditLog.approvalId,
  ip: adminAuditLog.ip,
  userAgent: adminAuditLog.userAgent,
  requestId: adminAuditLog.requestId,
};

const runColumns = {
  id: adminAuditChainRuns.id,
  startedAt: adminAuditChainRuns.startedAt,
  finishedAt: adminAuditChainRuns.finishedAt,
  rangeFrom: adminAuditChainRuns.rangeFrom,
  rangeTo: adminAuditChainRuns.rangeTo,
  rowsChecked: adminAuditChainRuns.rowsChecked,
  result: adminAuditChainRuns.result,
  firstBadChainSeq: sql<string | null>`(${adminAuditChainRuns.firstBadChainSeq})::text`,
  firstBadCreatedAt: adminAuditChainRuns.firstBadCreatedAt,
  lastChainSeq: sql<string | null>`(${adminAuditChainRuns.lastChainSeq})::text`,
  breakCause: adminAuditChainRuns.breakCause,
  nullChainSeqRows: adminAuditChainRuns.nullChainSeqRows,
  runBy: adminAuditChainRuns.runBy,
  incidentId: adminAuditChainRuns.incidentId,
};

/** The shared search conditions (`@1minitman/db`), also used by the export build (TRX-118). */
export const auditConditions = (range: AuditRange, filters: AuditFilters): SQL[] =>
  auditLogConditions(range, filters);
export { likePrefix };

export const createAuditLogRepository = (database: Database): AuditLogRepository => {
  const { db } = database;
  return {
    async queryMaxDays() {
      const [row] = await db
        .select({ value: remoteConfig.value })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, 'admin.audit_query_max_days'))
        .limit(1);
      return row?.value;
    },

    async list(query, range, filters) {
      const page = auditList.plan(query);
      const rows = await db
        .select({ ...entryColumns, cursor_key: page.key })
        .from(adminAuditLog)
        .leftJoin(adminUsers, eq(adminUsers.id, adminAuditLog.adminId))
        .where(and(...auditConditions(range, filters), page.where))
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => row as AuditEntryRow);
    },

    async entry(createdAt, id) {
      const [row] = await db
        .select({
          ...entryColumns,
          before: adminAuditLog.before,
          after: adminAuditLog.after,
          chainSeq: sql<string | null>`(${adminAuditLog.chainSeq})::text`,
          prevHash: hex(adminAuditLog.prevHash),
          rowHash: hex(adminAuditLog.rowHash),
        })
        .from(adminAuditLog)
        .leftJoin(adminUsers, eq(adminUsers.id, adminAuditLog.adminId))
        .where(
          and(
            eq(adminAuditLog.createdAt, sql`${createdAt}::timestamptz`),
            eq(adminAuditLog.id, sql`${id}::bigint`),
          ),
        )
        .limit(1);
      return (row as AuditEntryDetailRow | undefined) ?? null;
    },

    async latestNightlyRun() {
      const [row] = await db
        .select(runColumns)
        .from(adminAuditChainRuns)
        .where(
          and(
            isNotNull(adminAuditChainRuns.finishedAt),
            isNotNull(adminAuditChainRuns.result),
            isNull(adminAuditChainRuns.runBy),
          ),
        )
        .orderBy(desc(adminAuditChainRuns.startedAt), desc(adminAuditChainRuns.id))
        .limit(1);
      return (row as AuditChainRunRow | undefined) ?? null;
    },

    async latestRun(kind) {
      const [row] = await db
        .select(runColumns)
        .from(adminAuditChainRuns)
        .where(
          kind === 'nightly'
            ? isNull(adminAuditChainRuns.runBy)
            : isNotNull(adminAuditChainRuns.runBy),
        )
        .orderBy(desc(adminAuditChainRuns.startedAt), desc(adminAuditChainRuns.id))
        .limit(1);
      return (row as AuditChainRunRow | undefined) ?? null;
    },

    async queueExport(authority, { range, filters, format }) {
      const { caller } = authority;
      return withAuditedAdminTx(
        database,
        {
          actorKind: 'admin',
          adminId: authority.adminId,
          sessionId: authority.sessionId,
          permissionKey: 'audit.export',
          reason: authority.reason,
          ...(caller.ip ? { ip: caller.ip } : {}),
          ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
          ...(caller.requestId ? { requestId: caller.requestId } : {}),
        },
        async (tx, audit) => {
          // The range travels in `filters` (the table has no range columns); the hashes are
          // always in the file (rule 40), so the build job is told so rather than asked.
          const stored = {
            ...filters,
            from: range.from.toISOString(),
            to: range.to.toISOString(),
            include_hashes: true,
          };
          const [row] = await tx
            .insert(adminExports)
            .values({
              requestedBy: authority.adminId,
              permissionKey: 'audit.export',
              module: AUDIT_EXPORT_MODULE,
              kind: AUDIT_EXPORT_KIND,
              filters: stored,
              format,
            })
            .returning(EXPORT_COLUMNS);
          if (!row) throw new Error('admin_exports insert returned no row');
          await audit({
            action: 'audit.export',
            targetType: 'admin_export',
            targetId: row.id,
            after: {
              format,
              from: stored.from,
              to: stored.to,
              filters: Object.keys(filters).sort(),
            },
            plain: ['format', 'from', 'to', 'filters'],
          });
          return row as QueuedExportRow;
        },
      );
    },

    // "Verify range now" (TRX-181): the only route that files `audit.verify_chain`. The worker
    // sends the range to the job, which stores the run with `run_by` and the range.
    async queueChainRun(authority, range) {
      const { caller } = authority;
      return withAuditedAdminTx(
        database,
        {
          actorKind: 'admin',
          adminId: authority.adminId,
          sessionId: authority.sessionId,
          permissionKey: 'audit.verify_chain',
          ...(caller.ip ? { ip: caller.ip } : {}),
          ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
          ...(caller.requestId ? { requestId: caller.requestId } : {}),
        },
        async (tx, audit) => {
          const [job] = (await tx.execute(sql`
            SELECT run_now_allowed, is_destructive, is_active FROM worker_jobs
             WHERE name = ${AUDIT_VERIFY_CHAIN_JOB} FOR SHARE`)) as unknown as {
            run_now_allowed: boolean;
            is_destructive: boolean;
            is_active: boolean;
          }[];
          if (!job || !job.run_now_allowed || job.is_destructive || !job.is_active) {
            throw new ProblemError('illegal_state', {
              detail: 'The chain check cannot be run on demand now.',
            });
          }
          const params = { from: range.from.toISOString(), to: range.to.toISOString() };
          // One waiting run per job (the partial unique index of 0020): a second click is a 409.
          const [created] = (await tx.execute(sql`
            INSERT INTO job_run_requests (job_name, kind, requested_by, params)
            VALUES (${AUDIT_VERIFY_CHAIN_JOB}, 'run', ${authority.adminId}::uuid,
                    ${JSON.stringify(params)}::jsonb)
            ON CONFLICT DO NOTHING
            RETURNING id`)) as unknown as { id: string }[];
          if (!created) {
            throw new ProblemError('duplicate', {
              detail: 'A chain check is still waiting to start.',
            });
          }
          await audit({
            action: 'audit.chain.verify_request',
            targetType: 'job_run_requests',
            targetId: created.id,
            after: { job_name: AUDIT_VERIFY_CHAIN_JOB, ...params, status: 'pending' },
            plain: ['job_name', 'from', 'to', 'status'],
          });
          return { requestId: created.id };
        },
      );
    },

    async queueMatrixExport(authority, { format }) {
      const { caller } = authority;
      return withAuditedAdminTx(
        database,
        {
          actorKind: 'admin',
          adminId: authority.adminId,
          sessionId: authority.sessionId,
          permissionKey: 'audit.export',
          reason: authority.reason,
          ...(caller.ip ? { ip: caller.ip } : {}),
          ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
          ...(caller.requestId ? { requestId: caller.requestId } : {}),
        },
        async (tx, audit) => {
          // No range or filters: the file is the whole matrix at build time.
          const [row] = await tx
            .insert(adminExports)
            .values({
              requestedBy: authority.adminId,
              permissionKey: 'audit.export',
              module: MATRIX_EXPORT_MODULE,
              kind: MATRIX_EXPORT_KIND,
              filters: {},
              format,
            })
            .returning(EXPORT_COLUMNS);
          if (!row) throw new Error('admin_exports insert returned no row');
          await audit({
            action: 'role.matrix.export',
            targetType: 'admin_export',
            targetId: row.id,
            after: { format },
            plain: ['format'],
          });
          return row as QueuedExportRow;
        },
      );
    },
  };
};
