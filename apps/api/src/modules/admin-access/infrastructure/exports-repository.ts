import type { Database } from '@1minitman/db';
import { adminExports, remoteConfig } from '@1minitman/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import type { ExportRow, ExportsRepository, LockedExport } from '../application/exports';
import { withAuditedAdminTx } from './audit-writer';

// Database side of the console exports (GAP-MOD01-05 (d), TRX-118). Every read is limited to
// the caller's own rows (`requested_by`).

/** `GET /exports`: newest first, the id breaking ties. Few rows per admin; no index needed. */
export const exportList = defineKeysetList({
  list: 'admin.exports',
  sorts: {
    'created_at:desc': { column: adminExports.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: adminExports.id,
});

const exportColumns = {
  id: adminExports.id,
  module: adminExports.module,
  kind: adminExports.kind,
  format: adminExports.format,
  status: adminExports.status,
  filters: adminExports.filters,
  createdAt: adminExports.createdAt,
  expiresAt: adminExports.expiresAt,
  rowCount: sql<string | null>`(${adminExports.rowCount})::text`,
  bytes: sql<string | null>`(${adminExports.bytes})::text`,
  error: adminExports.error,
  downloadCount: adminExports.downloadCount,
  downloadedAt: adminExports.downloadedAt,
};

/** The row of a queued export as the POST that made it answers. */
export const EXPORT_COLUMNS = exportColumns;

/**
 * The audit action prefix per console page: `<prefix>.export.download`, the form of [ADM]
 * `revenue.export.download`. A page that adds exports adds its prefix here.
 */
const DOWNLOAD_PREFIX: Record<string, string> = {
  A07: 'audit',
  // P-0538 (TRX-323): the A05 permission matrix export, after its `role.matrix.export`.
  A05: 'role.matrix',
  // MOD-05-API-02 (P-0396): the member directory's export, `member.export.download`.
  A09: 'member',
  // MOD-15-API-08b (P-0645): the A29 waitlist export, after its approval.
  A29: 'waitlist',
  // P-0529 (TRX-311): A19 billing and A23 revenue.
  A19: 'billing',
  A23: 'revenue',
  // P-0963: the A35 research export, `research.export.download`.
  A35: 'research',
  // P-0965: the A34 analytics export, `analytics.export.download`.
  A34: 'analytics',
};

/** P-1043 (TRX-819): the life of one console export link (migration 0322). */
export const EXPORT_LINK_TTL_KEY = 'admin.export_link_ttl_minutes';

/** The export went between the permission read and the lock. */
class ExportGone extends Error {}

const own = (adminId: string, id: string) =>
  and(eq(adminExports.id, id), eq(adminExports.requestedBy, adminId));

export const createExportsRepository = (database: Database): ExportsRepository => {
  const { db } = database;
  return {
    async list(adminId, query, filters) {
      const page = exportList.plan(query);
      const rows = await db
        .select({ ...exportColumns, cursor_key: page.key })
        .from(adminExports)
        .where(
          and(
            eq(adminExports.requestedBy, adminId),
            filters.status ? eq(adminExports.status, filters.status) : undefined,
            filters.module ? eq(adminExports.module, filters.module) : undefined,
            page.where,
          ),
        )
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => row as ExportRow);
    },

    async get(adminId, id) {
      const [row] = await db
        .select(exportColumns)
        .from(adminExports)
        .where(own(adminId, id))
        .limit(1);
      return (row as ExportRow | undefined) ?? null;
    },

    async permissionOf(adminId, id) {
      const [row] = await db
        .select({ permissionKey: adminExports.permissionKey })
        .from(adminExports)
        .where(own(adminId, id))
        .limit(1);
      return row?.permissionKey ?? null;
    },

    async scopeSubjectOf(adminId, id) {
      const [row] = await db
        .select({
          permissionKey: adminExports.permissionKey,
          module: adminExports.module,
          kind: adminExports.kind,
          filters: adminExports.filters,
        })
        .from(adminExports)
        .where(own(adminId, id))
        .limit(1);
      return row ? { ...row, filters: (row.filters ?? {}) as Record<string, unknown> } : null;
    },

    // P-1043 (TRX-819): read on every link, so an edit applies to the next one.
    async linkTtlMinutes() {
      const [row] = await db
        .select({ value: remoteConfig.value })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, EXPORT_LINK_TTL_KEY))
        .limit(1);
      return row?.value ?? null;
    },

    async recordDownload(authority, id, decide) {
      const { caller } = authority;
      // The audit row carries the permission the export was made under; it never changes.
      const permissionKey = await this.permissionOf(authority.adminId, id);
      if (!permissionKey) return null;
      try {
        return await withAuditedAdminTx(
          database,
          {
            actorKind: 'admin',
            adminId: authority.adminId,
            sessionId: authority.sessionId,
            permissionKey,
            ...(caller.ip ? { ip: caller.ip } : {}),
            ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
            ...(caller.requestId ? { requestId: caller.requestId } : {}),
          },
          async (tx, audit) => {
            const [row] = await tx
              .select({
                status: adminExports.status,
                permissionKey: adminExports.permissionKey,
                module: adminExports.module,
                storageKey: adminExports.storageKey,
                expiresAt: adminExports.expiresAt,
              })
              .from(adminExports)
              .where(own(authority.adminId, id))
              .for('update');
            if (!row) throw new ExportGone();
            // A refusal thrown here rolls the transaction back: nothing is counted or audited.
            const result = decide(row as LockedExport);
            const [counted] = await tx
              .update(adminExports)
              .set({
                downloadCount: sql`${adminExports.downloadCount} + 1`,
                downloadedAt: sql`now()`,
              })
              .where(eq(adminExports.id, id))
              .returning({ downloadCount: adminExports.downloadCount });
            const prefix = DOWNLOAD_PREFIX[row.module];
            if (!prefix) throw new Error(`no download action for exports of ${row.module}`);
            await audit({
              action: `${prefix}.export.download`,
              targetType: 'admin_export',
              targetId: id,
              after: { download_count: counted?.downloadCount ?? null },
              plain: ['download_count'],
            });
            return result;
          },
        );
      } catch (error) {
        if (error instanceof ExportGone) return null;
        throw error;
      }
    },
  };
};
