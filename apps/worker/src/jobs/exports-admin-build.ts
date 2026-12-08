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
import type { ExportStorage } from '../exports/settings';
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
  format: string;
  filters: Record<string, unknown>;
  claimedAt: Date;
}

export interface ExportsBuildDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  now?: () => Date;
  batchRows?: number;
}

/**
 * Takes the oldest exportable row in a short transaction: a `queued` one, or a `building` one
 * whose lease has run out. Rows another worker holds are skipped (`SKIP LOCKED`).
 */
export const claimExport = async (database: Database, at: Date): Promise<Claim | null> => {
  const staleBefore = new Date(at.getTime() - EXPORT_LEASE_MS);
  const rows = await withWorkerTx(database, (tx) =>
    tx.execute<{ id: string; format: string; filters: Record<string, unknown> }>(sql`
      UPDATE admin_exports SET status = 'building', claimed_at = ${at.toISOString()}::timestamptz
       WHERE id = (
         SELECT id FROM admin_exports
          WHERE module = ${AUDIT_MODULE} AND kind = ${AUDIT_KIND}
            AND (status = 'queued'
                 OR (status = 'building' AND claimed_at < ${staleBefore.toISOString()}::timestamptz))
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING id, format, filters`),
  );
  const row = rows[0];
  return row ? { id: row.id, format: row.format, filters: row.filters, claimedAt: at } : null;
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
export const requestOf = (claim: Claim) => {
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
  logger.warn('audit export failed', { export_id: claim.id, error, ended });
  return ended;
};

/**
 * `exports.admin.build` (MOD-01-WRK-02, rule 40; TRX-117, TRX-118). Every minute (migration
 * 0011): claims one audit export, writes CSV or JSONL with the hashes to a temporary file, PUTs it
 * to the `exports` bucket and marks it `ready` with `expires_at` = now + the link life, and the
 * requester's `export.ready` notification, in one short transaction.
 */
export const createExportsAdminBuild = (deps: ExportsBuildDeps) =>
  defineJob({
    name: 'exports.admin.build',
    expireInSeconds: EXPORT_BUILD_EXPIRE_SECONDS,
    async handle(_payload, { database, logger, signal }) {
      const now = deps.now ?? (() => new Date());
      const claim = await claimExport(database, now());
      if (!claim) return;
      const storage = deps.storage();
      if (!storage.ok) {
        await fail(database, claim, 'storage_not_configured', logger);
        return;
      }
      // Read before any work: an unusable key leaves the row to be claimed again (TRX-118).
      const hours = await linkHours(database);
      let request: ReturnType<typeof requestOf>;
      try {
        request = requestOf(claim);
      } catch (error) {
        if (!(error instanceof ExportRefused)) throw error;
        await fail(database, claim, `invalid_request:${error.message}`, logger);
        return;
      }
      const key = auditExportKey(claim.id, request.format);
      const dir = await mkdtemp(join(tmpdir(), 'audit-export-'));
      try {
        const path = join(dir, `export.${request.format}`);
        const file = await writeAuditFile(database, path, request, {
          batchRows: deps.batchRows ?? EXPORT_BATCH_ROWS,
          ...(signal ? { signal } : {}),
        });
        await putObject(
          storage.target,
          key,
          { file: Bun.file(path), sha256: file.sha256, contentType: CONTENT_TYPES[request.format] },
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
          logger.warn('audit export was claimed again before it finished', { export_id: claim.id });
          return;
        }
        logger.info('audit export ready', {
          export_id: claim.id,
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
