import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { defineKeysetList } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import type { AdminDataExport, AdminExportStore, AdminExportWrite } from '../application/ports';
import {
  createdStatus,
  EXPORT_CREATE_ACTION,
  EXPORT_RETRY_ACTION,
  exportRefusal,
} from '../domain/exports';

// A36 Exports on PostgreSQL as the admin API login (MOD-16-API-03; plan §4.1 admin table,
// `GET /privacy/exports` with create and retry; [ADM A36]; TRX-063; TRX-411; coordinator rulings
// of 16 Dec 2026, Q2–Q4). The admin login bypasses row-level security. Reads write no audit row;
// each write is one audited transaction on the rows it holds locked. No query here selects
// `storage_key`.

type Row = Record<string, unknown>;

const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

const isoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

/** The export columns the keyset needs (no drizzle model of the table exists yet). */
const exportsTable = pgTable('data_export_requests', {
  id: uuid('id').notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
});

/** A36 Exports: newest request first, the id breaking ties. */
export const adminExportList = defineKeysetList({
  list: 'admin.privacy.exports',
  sorts: {
    'requested_at:desc': {
      column: exportsTable.requestedAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: exportsTable.id,
});

/** Every column A36 shows, with the linked request's public reference. Never `storage_key`. */
const COLUMNS = sql`data_export_requests.id::text AS id,
  data_export_requests.user_id::text AS user_id, data_export_requests.status::text AS status,
  data_export_requests.requested_on::text AS requested_on, data_export_requests.requested_at,
  data_export_requests.ready_at, data_export_requests.bytes::text AS bytes,
  data_export_requests.link_expires_at, data_export_requests.downloaded_at,
  data_export_requests.error, data_export_requests.privacy_request_id::text AS privacy_request_id,
  privacy_requests.public_ref AS privacy_request_ref`;
const FROM = sql`FROM data_export_requests
  LEFT JOIN privacy_requests ON privacy_requests.id = data_export_requests.privacy_request_id`;

export const toAdminExport = (row: Row): AdminDataExport => ({
  id: row.id as string,
  user_id: row.user_id as string,
  status: row.status as AdminDataExport['status'],
  requested_on: row.requested_on as string,
  requested_at: isoOrNull(row.requested_at)!,
  ready_at: isoOrNull(row.ready_at),
  bytes: (row.bytes as string | null) ?? null,
  link_expires_at: isoOrNull(row.link_expires_at),
  downloaded_at: isoOrNull(row.downloaded_at),
  error: (row.error as string | null) ?? null,
  privacy_request_id: (row.privacy_request_id as string | null) ?? null,
  privacy_request_ref: (row.privacy_request_ref as string | null) ?? null,
});

/** `data_export_requests` is personal (PII: personal [SQL]); these audited fields are plain. */
export const EXPORT_PLAIN = ['status', 'privacy_request_id'] as const;

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Extract<AdminExportWrite, { ok: false }>) {
    super(refusal.code);
  }
}

const stop = (code: 'not_found' | 'illegal_state', detail?: string): never => {
  throw new Stop({ ok: false, code, ...(detail ? { detail } : {}) });
};

const audited = (
  database: Database,
  context: AuditContext,
  fn: Parameters<typeof withAuditedAdminTx<{ created: boolean; value: AdminDataExport }>>[2],
): Promise<AdminExportWrite> =>
  withAuditedAdminTx(database, context, fn)
    .then((done): AdminExportWrite => ({ ok: true, ...done }))
    .catch((error: unknown): AdminExportWrite => {
      if (error instanceof Stop) return error.refusal;
      throw error;
    });

const byId = async (tx: Tx, id: string) => {
  const [row] = await rows(
    tx,
    sql`SELECT ${COLUMNS} ${FROM} WHERE data_export_requests.id = ${id}::uuid`,
  );
  return toAdminExport(row!);
};

export const createAdminExportStore = (database: Database): AdminExportStore => ({
  async list({ status, limit, cursor }) {
    const page = adminExportList.plan({
      limit,
      sort: 'requested_at:desc',
      ...(cursor ? { cursor } : {}),
    });
    const filters: SQL[] = [sql`true`];
    if (status) filters.push(sql`data_export_requests.status = ${status}::export_status_t`);
    if (page.where) filters.push(page.where);
    const found = await rows(
      database.db,
      sql`SELECT ${COLUMNS}, ${page.key} AS cursor_key ${FROM}
           WHERE ${sql.join(filters, sql` AND `)}
           ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
    );
    return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toAdminExport);
  },

  createForRequest: (context, requestId) =>
    audited(database, context, async (tx, audit) => {
      const [request] = await rows(
        tx,
        sql`SELECT id::text AS id, user_id::text AS user_id, kind::text AS kind, source, status,
                   identity_verified_at
              FROM privacy_requests WHERE id = ${requestId}::uuid FOR UPDATE`,
      );
      if (!request) return stop('not_found');
      const userId = (request.user_id as string | null) ?? null;
      const refusal = exportRefusal({
        kind: request.kind as string,
        userId,
        status: request.status as string,
      });
      if (refusal || !userId) return stop('illegal_state', refusal ?? undefined);
      const status = createdStatus({
        source: request.source as string,
        identityVerifiedAt: request.identity_verified_at
          ? new Date(request.identity_verified_at as string | Date)
          : null,
      });

      // TRX-063: a legal hold never stops an export, so none is read. One export a day per
      // member (`UNIQUE (user_id, requested_on)`): today's row is linked instead (ruling Q4).
      const [made] = await rows(
        tx,
        sql`INSERT INTO data_export_requests (user_id, status, privacy_request_id)
            VALUES (${userId}::uuid, ${status}::export_status_t, ${requestId}::uuid)
            ON CONFLICT (user_id, requested_on) DO NOTHING
            RETURNING id::text AS id`,
      );
      if (made) {
        const value = await byId(tx, made.id as string);
        await audit({
          action: EXPORT_CREATE_ACTION,
          targetType: 'data_export_requests',
          targetId: value.id,
          before: null,
          after: { status: value.status, privacy_request_id: value.privacy_request_id },
          plain: EXPORT_PLAIN,
        });
        return { created: true, value };
      }

      const [today] = await rows(
        tx,
        sql`SELECT id::text AS id, status::text AS status,
                   privacy_request_id::text AS privacy_request_id
              FROM data_export_requests
             WHERE user_id = ${userId}::uuid AND requested_on = CURRENT_DATE
               FOR UPDATE`,
      );
      if (!today) return stop('illegal_state');
      const linked = (today.privacy_request_id as string | null) ?? null;
      if (linked !== null && linked !== requestId) {
        return stop('illegal_state', "Today's export of this member serves another request.");
      }
      await tx.execute(
        sql`UPDATE data_export_requests SET privacy_request_id = ${requestId}::uuid
             WHERE id = ${today.id as string}::uuid`,
      );
      const value = await byId(tx, today.id as string);
      await audit({
        action: EXPORT_CREATE_ACTION,
        targetType: 'data_export_requests',
        targetId: value.id,
        before: { status: today.status, privacy_request_id: linked },
        after: { status: value.status, privacy_request_id: value.privacy_request_id },
        plain: EXPORT_PLAIN,
      });
      return { created: false, value };
    }),

  retry: (context, exportId) =>
    audited(database, context, async (tx, audit) => {
      const [row] = await rows(
        tx,
        sql`SELECT status::text AS status, error FROM data_export_requests
             WHERE id = ${exportId}::uuid FOR UPDATE`,
      );
      if (!row) return stop('not_found');
      if (row.status !== 'failed') return stop('illegal_state', 'Only a failed export is retried.');
      await tx.execute(
        sql`UPDATE data_export_requests SET status = 'requested', error = NULL
             WHERE id = ${exportId}::uuid`,
      );
      const value = await byId(tx, exportId);
      await audit({
        action: EXPORT_RETRY_ACTION,
        targetType: 'data_export_requests',
        targetId: value.id,
        before: { status: row.status, error: row.error },
        after: { status: value.status, error: null },
        plain: EXPORT_PLAIN,
      });
      return { created: false, value };
    }),
});
