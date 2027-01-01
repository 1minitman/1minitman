import type { Database } from '@1minitman/db';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import type { AdminDeletionItem, AdminDeletionReads } from '../application/ports';
import { LEGAL_HOLDS_PERMISSION } from '../domain/deletions';

// A36 Deletions on PostgreSQL as the admin API login (MOD-16-API-04; plan §4.1 admin table,
// `GET /privacy/deletions`, "deletion rows with hold state"; [ADM A36]; ruling Q7 of 16 Dec 2026).
// Reads `account_deletions`, `has_legal_hold('user', …)` and, P-1406, `member_objects_pending()`:
// the count of the member's objects still listed for deletion (migration 0376). The reasons, the
// note and the story opt-in are never read. The hold's LH reference is read only for an admin who
// holds `privacy.legal_holds` (global only, [SQL] `allowed_scopes` default). Not audited (plan
// §4.1).

type Row = Record<string, unknown>;

/** The two columns the list's keyset needs (no drizzle model of the table exists yet). */
const deletions = pgTable('account_deletions', {
  id: uuid('id').notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
});

/** A36 Deletions: newest request first, the id breaking ties. */
export const adminDeletionList = defineKeysetList({
  list: 'admin.privacy.deletions',
  sorts: {
    'requested_at:desc': { column: deletions.requestedAt, kind: 'timestamp', direction: 'desc' },
  },
  id: deletions.id,
});

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null ? null : iso(value));

/** Whether the admin holds `privacy.legal_holds` (global, as the permission allows only that). */
export const seesHoldsQuery = (adminId: string): SQL => sql`
  SELECT EXISTS (SELECT 1 FROM v_admin_effective_permissions
                  WHERE admin_id = ${adminId}::uuid
                    AND permission_key = ${LEGAL_HOLDS_PERMISSION}
                    AND scope_kind = 'global') AS sees`;

/** The covering hold of a member (live or waiting for approval: `has_legal_hold()`'s rule). */
const HOLD_REF = sql`(SELECT h.public_ref FROM legal_holds h
                       WHERE h.scope_kind = 'user' AND h.scope_id = account_deletions.user_id
                         AND h.released_at IS NULL AND h.status IN ('pending_approval', 'live')
                       ORDER BY h.placed_at DESC, h.id DESC LIMIT 1)`;

export const createAdminDeletionReads = (database: Database): AdminDeletionReads => ({
  async list({ adminId, status, limit, cursor }) {
    const [who] = (await database.db.execute(seesHoldsQuery(adminId))) as unknown as {
      sees: boolean;
    }[];
    const seesHolds = who?.sees === true;
    const page = adminDeletionList.plan({
      limit,
      sort: 'requested_at:desc',
      ...(cursor ? { cursor } : {}),
    });
    const found = (await database.db.execute(sql`
      SELECT account_deletions.id::text AS id, account_deletions.user_id::text AS user_id,
             account_deletions.status::text AS status, account_deletions.source,
             account_deletions.requested_at, account_deletions.scheduled_for,
             account_deletions.reminder_sent_at, account_deletions.cancelled_at,
             account_deletions.executed_at, account_deletions.store_cancel_warned,
             account_deletions.web_billing_cancelled_at,
             has_legal_hold('user', account_deletions.user_id) AS has_legal_hold,
             member_objects_pending(account_deletions.user_id) AS objects_pending,
             ${seesHolds ? HOLD_REF : sql`NULL`} AS legal_hold_ref,
             ${page.key} AS cursor_key
        FROM account_deletions
       WHERE true
         ${status ? sql`AND account_deletions.status = ${status}::deletion_status_t` : sql``}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`)) as unknown as (Row & {
      cursor_key: string;
      id: string;
    })[];
    return page.toResponse(found, (row): AdminDeletionItem => ({
      id: row.id,
      user_id: row.user_id as string,
      status: row.status as AdminDeletionItem['status'],
      source: row.source as AdminDeletionItem['source'],
      requested_at: iso(row.requested_at),
      scheduled_for: iso(row.scheduled_for),
      reminder_sent_at: isoOrNull(row.reminder_sent_at),
      cancelled_at: isoOrNull(row.cancelled_at),
      executed_at: isoOrNull(row.executed_at),
      store_cancel_warned: row.store_cancel_warned === true,
      web_billing_cancelled_at: isoOrNull(row.web_billing_cancelled_at),
      objects_pending: Number(row.objects_pending ?? 0),
      has_legal_hold: row.has_legal_hold === true,
      ...(seesHolds ? { legal_hold_ref: (row.legal_hold_ref as string | null) ?? null } : {}),
    }));
  },
});
