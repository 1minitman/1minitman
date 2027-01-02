import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditHashInput,
  auditLogWhere,
  withWorkerTx,
  type AuditLogFilters,
  type Database,
} from '@1minitman/db';
import { adminAuditLog, adminExports, remoteConfig } from '@1minitman/db/schema';
import { deleteObject, putObject, type ObjectTarget } from '@1minitman/storage';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import {
  auditExportKey,
  CONTENT_TYPES,
  csvHeader,
  csvLine,
  jsonLine,
  type AuditExportRow,
} from '../exports/audit-file';
import {
  MATRIX_KIND,
  MATRIX_MODULE,
  matrixCsv,
  matrixExportKey,
  type MatrixData,
} from '../exports/matrix-file';
import {
  MEMBERS_KIND,
  MEMBERS_MODULE,
  memberIdsOf,
  membersCsv,
  membersExportKey,
  readMembers,
} from '../exports/members-file';
import {
  BILLING_MODULE,
  BILLING_TABLES,
  billingBatch,
  billingColumns,
  billingExportKey,
  csvHead,
  csvRow,
  REVENUE_COLUMNS,
  REVENUE_KIND,
  REVENUE_MODULE,
  revenueExportKey,
  revenueQuery,
  type BillingTable,
  type DayRange,
} from '../exports/billing-file';
import {
  ANALYTICS_KIND,
  ANALYTICS_MODULE,
  analyticsExportKey,
  analyticsPlanOf,
  writeAnalyticsFile,
  type AnalyticsPlan,
} from '../exports/analytics-file';
import {
  RESEARCH_KIND,
  RESEARCH_MODULE,
  researchExportKey,
  writeResearchFile,
} from '../exports/research-file';
import type { ExportStorage } from '../exports/settings';
import {
  WAITLIST_KIND,
  WAITLIST_MODULE,
  waitlistExportKey,
  waitlistFiltersOf,
  writeWaitlistCsv,
} from '../exports/waitlist-file';
import type { FieldCipher } from '@1minitman/storage';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';

/**
 * How long a claim holds an export (TRX-118): a `building` row older than this is claimed again,
 * because the worker that took it stopped half-way. A constant of the job, not a setting.
 */
export const EXPORT_LEASE_MS = 30 * 60_000;
/**
 * How long one build attempt may run (TRX-118): below the lease, so the queue stops a stuck
 * attempt before another worker may claim the export again. Checked by a test.
 */
export const EXPORT_BUILD_EXPIRE_SECONDS = 25 * 60;
/** Rows read per statement; each read is its own short statement, never one long transaction. */
export const EXPORT_BATCH_ROWS = 1000;
/** `admin_exports.module` and `kind` of an audit export (TRX-117). */
const AUDIT_MODULE = 'A07';
const AUDIT_KIND = 'audit_log';
/** `admin.export_link_valid_hours` is seeded with min 1 and max 24 (migration 0009). */
const LINK_HOURS_MIN = 1;
const LINK_HOURS_MAX = 24;
const FILTER_KEYS = [
  'admin_id',
  'actor_kind',
  'action',
  'target_type',
  'target_id',
  'permission_key',
  'approval_id',
  'has_reason',
  'q',
] as const;

export interface Claim {
  id: string;
  /** What to build: `A07`/`audit_log` or `A05`/`role_matrix`; anything else is refused. */
  module: string;
  kind: string;
  format: string;
  filters: Record<string, unknown>;
  claimedAt: Date;
}

export interface ExportsBuildDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  /** The field cipher, for the A29 waitlist export's addresses (P-0645); read at run time. */
  cipher?: () => FieldCipher | null;
  now?: () => Date;
  batchRows?: number;
  /**
   * Tests only (P-1460): claims among these rows alone, so a test never takes a row another suite
   * left due on a shared database. Set only by test code, never from settings; absent, every row.
   */
  onlyIds?: readonly string[];
}

/**
 * Takes the oldest exportable row in a short transaction: a `queued` one, or a `building` one
 * whose lease has run out. Rows another worker holds are skipped (`SKIP LOCKED`). Every kind is
 * claimed, so one the job cannot build fails with a reason instead of waiting for ever.
 */
export const claimExport = async (
  database: Database,
  at: Date,
  onlyIds?: readonly string[],
): Promise<Claim | null> => {
  const staleBefore = new Date(at.getTime() - EXPORT_LEASE_MS);
  const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
  const rows = await withWorkerTx(database, (tx) =>
    tx.execute<{
      id: string;
      module: string;
      kind: string;
      format: string;
      filters: Record<string, unknown>;
    }>(sql`
      UPDATE admin_exports SET status = 'building', claimed_at = ${at.toISOString()}::timestamptz
       WHERE id = (
         SELECT id FROM admin_exports
          WHERE (status = 'queued'
             OR (status = 'building' AND claimed_at < ${staleBefore.toISOString()}::timestamptz))
            AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING id, module, kind, format, filters`),
  );
  const row = rows[0];
  return row ? { ...row, claimedAt: at } : null;
};

/** The link life in hours, or null when the value is not a whole number within 1–24. */
export const parseLinkHours = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= LINK_HOURS_MIN &&
  value <= LINK_HOURS_MAX
    ? value
    : null;

/** The link life (rule 40); a missing or invalid key throws: the row is claimed again later. */
const linkHours = async (database: Database): Promise<number> => {
  const [row] = await database.db
    .select({ value: remoteConfig.value })
    .from(remoteConfig)
    .where(eq(remoteConfig.key, 'admin.export_link_valid_hours'))
    .limit(1);
  const hours = parseLinkHours(row?.value);
  if (hours === null) throw new Error('admin.export_link_valid_hours is missing or invalid');
  return hours;
};

class ExportRefused extends Error {}

const isExportFormat = (value: string): value is 'csv' | 'jsonl' =>
  value === 'csv' || value === 'jsonl';

/** The range and filters the API stored (TRX-117), checked again: the row is data, not code. */
export const requestOf = (claim: Pick<Claim, 'format' | 'filters'>) => {
  const format = isExportFormat(claim.format) ? claim.format : null;
  if (!format) throw new ExportRefused('format');
  const { from, to } = claim.filters;
  const range = { from: new Date(String(from)), to: new Date(String(to)) };
  if (Number.isNaN(range.from.getTime()) || Number.isNaN(range.to.getTime())) {
    throw new ExportRefused('range');
  }
  const filters: AuditLogFilters = {};
  for (const key of FILTER_KEYS) {
    const value = claim.filters[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new ExportRefused('filters');
    (filters as Record<string, string>)[key] = value;
  }
  return { format, range, filters };
};

const exportColumns = {
  chain_seq: sql<string>`(${adminAuditLog.chainSeq})::text`,
  id: sql<string>`(${adminAuditLog.id})::text`,
  created_at: sql<string>`to_char(${adminAuditLog.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  actor_kind: sql<string>`(${adminAuditLog.actorKind})::text`,
  admin_id: sql<string | null>`(${adminAuditLog.adminId})::text`,
  session_id: sql<string | null>`(${adminAuditLog.sessionId})::text`,
  permission_key: adminAuditLog.permissionKey,
  action: adminAuditLog.action,
  target_type: adminAuditLog.targetType,
  target_id: adminAuditLog.targetId,
  reason: adminAuditLog.reason,
  approval_id: sql<string | null>`(${adminAuditLog.approvalId})::text`,
  before: sql<string | null>`(${adminAuditLog.before})::text`,
  after: sql<string | null>`(${adminAuditLog.after})::text`,
  // As the hash saw it (`to_jsonb` of the inet), not `inet::text`, which adds the mask.
  ip: sql<string | null>`to_jsonb(${adminAuditLog}) ->> 'ip'`,
  user_agent: adminAuditLog.userAgent,
  request_id: adminAuditLog.requestId,
  prev_hash: sql<string | null>`encode(${adminAuditLog.prevHash}, 'hex')`,
  row_hash: sql<string | null>`encode(${adminAuditLog.rowHash}, 'hex')`,
  hash_input: auditHashInput,
};

/**
 * Writes the file in chain order, one short statement per batch (keyset on `chain_seq`), hashing
 * as it writes. Returns the row count, size and SHA-256 of the file.
 */
export const writeAuditFile = async (
  database: Database,
  path: string,
  request: ReturnType<typeof requestOf>,
  options: { batchRows: number; signal?: AbortSignal },
) => {
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  let bytes = 0;
  const write = (text: string) => {
    const chunk = Buffer.from(text, 'utf8');
    hash.update(chunk);
    bytes += chunk.byteLength;
    // Buffered by the sink; each batch is flushed and awaited below, which bounds the buffer.
    void sink.write(chunk);
  };
  if (request.format === 'csv') write(csvHeader());
  const line = request.format === 'csv' ? csvLine : jsonLine;
  let after = '-1';
  let rowCount = 0;
  try {
    for (;;) {
      if (options.signal?.aborted) throw new Error('export build stopped');
      const rows = (await database.db
        .select(exportColumns)
        .from(adminAuditLog)
        .where(
          and(
            auditLogWhere(request.range, request.filters),
            gt(adminAuditLog.chainSeq, sql`${after}::bigint`),
          ),
        )
        .orderBy(asc(adminAuditLog.chainSeq))
        .limit(options.batchRows)) as AuditExportRow[];
      for (const row of rows) write(line(row));
      rowCount += rows.length;
      const last = rows.at(-1);
      if (!last || rows.length < options.batchRows) break;
      after = last.chain_seq!;
      await sink.flush();
    }
  } finally {
    await sink.end();
  }
  return { rowCount, bytes, sha256: hash.digest('hex') };
};

/**
 * What a claim builds: an audit export, a matrix export, a member export (MOD-05-API-02, TRX-211),
 * a waitlist export (P-0645), a billing or revenue export (P-0529), or a refusal (`ExportRefused`).
 */
export type Plan =
  | { kind: 'audit'; request: ReturnType<typeof requestOf> }
  | { kind: 'matrix' }
  | { kind: 'members'; ids: string[] }
  | { kind: 'waitlist'; filters: NonNullable<ReturnType<typeof waitlistFiltersOf>> }
  | { kind: 'billing'; table: BillingTable; range: DayRange }
  | { kind: 'revenue'; range: DayRange; includeSandbox: boolean }
  | { kind: 'research'; studyId: string }
  | ({ kind: 'analytics' } & AnalyticsPlan);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** P-0529: the stored range, checked again: two whole days, in order, at most 366 apart. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const dayRangeOf = (filters: Record<string, unknown>): DayRange => {
  const { from, to } = filters;
  if (typeof from !== 'string' || typeof to !== 'string' || !DAY.test(from) || !DAY.test(to)) {
    throw new ExportRefused('range');
  }
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end - start > 366 * 86_400_000) {
    throw new ExportRefused('range');
  }
  return { from, to };
};

export const planOf = (claim: Claim): Plan => {
  if (claim.module === AUDIT_MODULE && claim.kind === AUDIT_KIND) {
    return { kind: 'audit', request: requestOf(claim) };
  }
  if (claim.module === MATRIX_MODULE && claim.kind === MATRIX_KIND) {
    if (claim.format !== 'csv') throw new ExportRefused('format');
    return { kind: 'matrix' };
  }
  if (claim.module === MEMBERS_MODULE && claim.kind === MEMBERS_KIND) {
    if (claim.format !== 'csv') throw new ExportRefused('format');
    const ids = memberIdsOf(claim.filters);
    if (!ids) throw new ExportRefused('filters');
    return { kind: 'members', ids };
  }
  // The A29 waitlist (MOD-15-API-08b, P-0645), queued by its approval's executor.
  if (claim.module === WAITLIST_MODULE && claim.kind === WAITLIST_KIND) {
    if (claim.format !== 'csv') throw new ExportRefused('format');
    const filters = waitlistFiltersOf(claim.filters);
    if (!filters) throw new ExportRefused('filters');
    return { kind: 'waitlist', filters };
  }
  if (claim.module === BILLING_MODULE) {
    const table = claim.kind.replace(/^billing_/, '');
    if (`billing_${table}` !== claim.kind || !BILLING_TABLES.includes(table as BillingTable)) {
      throw new ExportRefused('kind');
    }
    if (claim.format !== 'csv') throw new ExportRefused('format');
    return { kind: 'billing', table: table as BillingTable, range: dayRangeOf(claim.filters) };
  }
  if (claim.module === REVENUE_MODULE && claim.kind === REVENUE_KIND) {
    if (claim.format !== 'csv') throw new ExportRefused('format');
    const sandbox = claim.filters.include_sandbox ?? false;
    if (typeof sandbox !== 'boolean') throw new ExportRefused('filters');
    return { kind: 'revenue', range: dayRangeOf(claim.filters), includeSandbox: sandbox };
  }
  // The A35 research export (P-0963): one study, pseudonymous rows.
  if (claim.module === RESEARCH_MODULE && claim.kind === RESEARCH_KIND) {
    const studyId = claim.filters.study_id;
    if (claim.format !== 'csv') throw new ExportRefused('format');
    if (typeof studyId !== 'string' || !UUID.test(studyId)) throw new ExportRefused('filters');
    return { kind: 'research', studyId };
  }
  // The A34 analytics export (P-0965): a tab, its filters and the requester's scopes.
  if (claim.module === ANALYTICS_MODULE && claim.kind === ANALYTICS_KIND) {
    if (claim.format !== 'csv') throw new ExportRefused('format');
    const plan = analyticsPlanOf(claim.filters);
    if (!plan) throw new ExportRefused('filters');
    return { kind: 'analytics', ...plan };
  }
  throw new ExportRefused('kind');
};

/** The matrix as `/access/matrix` reads it, live roles only; one short statement each. */
export const readMatrix = async (database: Database): Promise<MatrixData> => {
  const [permissions, roles, holds] = await Promise.all([
    database.db.execute<{ key: string; domain: string; allowed_scopes: string[] }>(sql`
      SELECT key, domain, allowed_scopes::text[] AS allowed_scopes FROM admin_permissions`),
    database.db.execute<{ id: string; name: string; is_system: boolean }>(sql`
      SELECT id::text AS id, name, is_system FROM admin_roles WHERE archived_at IS NULL`),
    database.db.execute<{ role_id: string; permission_key: string }>(sql`
      SELECT role_id::text AS role_id, permission_key FROM admin_role_permissions`),
  ]);
  return { permissions: [...permissions], roles: [...roles], holds: [...holds] };
};

/** Writes the matrix file; its row count, size and SHA-256. */
const writeMatrixFile = async (database: Database, path: string) => {
  const { text, rowCount } = matrixCsv(await readMatrix(database));
  const body = Buffer.from(text, 'utf8');
  await Bun.write(path, body);
  return {
    rowCount,
    bytes: body.byteLength,
    sha256: createHash('sha256').update(body).digest('hex'),
  };
};

/** Writes the member file (the selected members' directory columns); its row count, size, hash. */
const writeMembersFile = async (database: Database, path: string, ids: readonly string[]) => {
  const { text, rowCount } = membersCsv(await readMembers(database, ids));
  const body = Buffer.from(text, 'utf8');
  await Bun.write(path, body);
  return {
    rowCount,
    bytes: body.byteLength,
    sha256: createHash('sha256').update(body).digest('hex'),
  };
};

/** Writes the waitlist file (P-0645); its row count, size and SHA-256. */
const writeWaitlistFile = async (
  database: Database,
  cipher: FieldCipher,
  path: string,
  filters: NonNullable<ReturnType<typeof waitlistFiltersOf>>,
) => {
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  let bytes = 0;
  try {
    const rowCount = await writeWaitlistCsv(database, cipher, filters, async (text) => {
      const chunk = Buffer.from(text, 'utf8');
      hash.update(chunk);
      bytes += chunk.byteLength;
      void sink.write(chunk);
      await sink.flush();
    });
    return { rowCount, bytes, sha256: hash.digest('hex') };
  } finally {
    await sink.end();
  }
};

/**
 * P-0529: a billing table in keyset batches, or A23's daily totals in one statement, hashing as
 * it writes. Returns the row count, size and SHA-256 of the file.
 */
export const writeBillingFile = async (
  database: Database,
  path: string,
  plan: Extract<Plan, { kind: 'billing' | 'revenue' }>,
  options: { batchRows: number; signal?: AbortSignal },
) => {
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  let bytes = 0;
  const write = (text: string) => {
    const chunk = Buffer.from(text, 'utf8');
    hash.update(chunk);
    bytes += chunk.byteLength;
    void sink.write(chunk);
  };
  let rowCount = 0;
  try {
    if (plan.kind === 'revenue') {
      write(csvHead(REVENUE_COLUMNS));
      const rows = await database.db.execute<Record<string, string>>(
        revenueQuery(plan.range, plan.includeSandbox),
      );
      for (const row of rows) write(csvRow(REVENUE_COLUMNS, row));
      rowCount = rows.length;
    } else {
      const columns = billingColumns(plan.table);
      write(csvHead(columns));
      let after: { at: string; id: string } | null = null;
      for (;;) {
        if (options.signal?.aborted) throw new Error('export build stopped');
        const rows: Record<string, string>[] = await database.db.execute<Record<string, string>>(
          billingBatch(plan.table, plan.range, after, options.batchRows),
        );
        for (const row of rows) write(csvRow(columns, row));
        rowCount += rows.length;
        const last: Record<string, string> | undefined = rows.at(-1);
        if (!last || rows.length < options.batchRows) break;
        after = { at: last.k_at!, id: last.k_id! };
        await sink.flush();
      }
    }
  } finally {
    await sink.end();
  }
  return { rowCount, bytes, sha256: hash.digest('hex') };
};

/** Ends a claim, only while it is still ours: a reclaimed export is never finished twice. */
const finish = async (
  database: Database,
  claim: Claim,
  values: Partial<typeof adminExports.$inferInsert>,
  notify: boolean,
): Promise<boolean> =>
  withWorkerTx(database, async (tx) => {
    const [row] = await tx
      .update(adminExports)
      .set(values)
      .where(
        and(
          eq(adminExports.id, claim.id),
          eq(adminExports.status, 'building'),
          eq(adminExports.claimedAt, claim.claimedAt),
        ),
      )
      .returning({ requestedBy: adminExports.requestedBy, kind: adminExports.kind });
    if (!row) return false;
    if (notify) {
      // The console bell (`export.ready`, [ADM A04]); the title is an identifier, not copy.
      await tx.execute(sql`
        INSERT INTO admin_notifications (admin_id, type, title, dedupe_key)
        VALUES (${row.requestedBy}::uuid, 'export.ready', ${row.kind}, ${`export.ready:${claim.id}`})
        ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);
    }
    return true;
  });

/** Ends the claim as failed; false when another worker has taken the export over since. */
const fail = async (database: Database, claim: Claim, error: string, logger: Logger) => {
  const ended = await finish(database, claim, { status: 'failed', error }, false);
  logger.warn('export failed', { export_id: claim.id, kind: claim.kind, error, ended });
  return ended;
};

/**
 * `exports.admin.build` (MOD-01-WRK-02, rule 40; TRX-117, TRX-118, TRX-184). Every minute
 * (migration 0011): claims one export, writes it to a temporary file (an audit export as CSV or
 * JSONL with the hashes; the permission matrix and a member selection as CSV), PUTs it to the `exports` bucket and marks
 * it `ready` with `expires_at` = now + the link life, and the requester's `export.ready`
 * notification, in one short transaction. A kind it cannot build fails as `invalid_request:kind`.
 */
export const createExportsAdminBuild = (deps: ExportsBuildDeps) =>
  defineJob({
    name: 'exports.admin.build',
    expireInSeconds: EXPORT_BUILD_EXPIRE_SECONDS,
    async handle(_payload, { database, logger, signal }) {
      const now = deps.now ?? (() => new Date());
      const claim = await claimExport(database, now(), deps.onlyIds);
      if (!claim) return;
      const storage = deps.storage();
      if (!storage.ok) {
        await fail(database, claim, 'storage_not_configured', logger);
        return;
      }
      // Read before any work: an unusable key leaves the row to be claimed again (TRX-118).
      const hours = await linkHours(database);
      let plan: Plan;
      try {
        plan = planOf(claim);
      } catch (error) {
        if (!(error instanceof ExportRefused)) throw error;
        await fail(database, claim, `invalid_request:${error.message}`, logger);
        return;
      }
      // The waitlist file opens addresses: without the field key it is not built at all.
      const cipher = plan.kind === 'waitlist' ? (deps.cipher?.() ?? null) : null;
      if (plan.kind === 'waitlist' && !cipher) {
        await fail(database, claim, 'field_key_not_configured', logger);
        return;
      }
      const format = plan.kind === 'audit' ? plan.request.format : 'csv';
      const key =
        plan.kind === 'audit'
          ? auditExportKey(claim.id, format)
          : plan.kind === 'members'
            ? membersExportKey(claim.id)
            : plan.kind === 'waitlist'
              ? waitlistExportKey(claim.id)
              : plan.kind === 'billing'
                ? billingExportKey(claim.id)
                : plan.kind === 'revenue'
                  ? revenueExportKey(claim.id)
                  : plan.kind === 'research'
                    ? researchExportKey(claim.id)
                    : plan.kind === 'analytics'
                      ? analyticsExportKey(claim.id)
                      : matrixExportKey(claim.id);
      const dir = await mkdtemp(join(tmpdir(), 'admin-export-'));
      try {
        const path = join(dir, `export.${format}`);
        const file =
          plan.kind === 'audit'
            ? await writeAuditFile(database, path, plan.request, {
                batchRows: deps.batchRows ?? EXPORT_BATCH_ROWS,
                ...(signal ? { signal } : {}),
              })
            : plan.kind === 'members'
              ? await writeMembersFile(database, path, plan.ids)
              : plan.kind === 'waitlist'
                ? await writeWaitlistFile(database, cipher!, path, plan.filters)
                : plan.kind === 'matrix'
                  ? await writeMatrixFile(database, path)
                  : plan.kind === 'research'
                    ? await writeResearchFile(database, path, plan.studyId)
                    : plan.kind === 'analytics'
                      ? await writeAnalyticsFile(database, path, plan)
                      : await writeBillingFile(database, path, plan, {
                          batchRows: deps.batchRows ?? EXPORT_BATCH_ROWS,
                          ...(signal ? { signal } : {}),
                        });
        await putObject(
          storage.target,
          key,
          { file: Bun.file(path), sha256: file.sha256, contentType: CONTENT_TYPES[format] },
          signal ? { signal } : {},
        );
        const readyAt = now();
        const ended = await finish(
          database,
          claim,
          {
            status: 'ready',
            rowCount: file.rowCount,
            bytes: file.bytes,
            storageKey: key,
            expiresAt: new Date(readyAt.getTime() + hours * 3_600_000),
            error: null,
          },
          true,
        );
        if (!ended) {
          logger.warn('export was claimed again before it finished', { export_id: claim.id });
          return;
        }
        logger.info('export ready', {
          export_id: claim.id,
          kind: claim.kind,
          rows: file.rowCount,
          bytes: file.bytes,
        });
      } catch (error) {
        // The claim is ended first. Only when it was still ours is a file that may have been
        // stored removed (best effort): after a takeover the key belongs to the new claim.
        if (await fail(database, claim, errorLabel(error), logger)) {
          await deleteStored(storage.target, key);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  });

const deleteStored = async (target: ObjectTarget, key: string) => {
  try {
    await deleteObject(target, key);
  } catch {
    // The purge does not see a failed row's object; the key is fixed, so a new request for the
    // same export id cannot exist either. Nothing else to do.
  }
};
