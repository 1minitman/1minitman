import type { ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { encodeCursor } from '../domain/config-admin';

// Shared by the admin config repositories (MOD-02-API-05, MOD-02-API-06): results, refusals,
// cursor pages and the audited write.

export type Row = Record<string, unknown>;
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: null;
  has_more: boolean;
}

export const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

/** The admin of an admin request's audit context. */
export const adminOf = (context: AuditContext): string => {
  if (context.actorKind !== 'admin') throw new Error('an admin config write needs an admin');
  return context.adminId;
};

export class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
export const stop = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Stop({ ok: false, code, ...(details ? { details } : {}) });
};

/** One page in a fixed order: `keyOf` gives a row's sort values, `after` the SQL filter. */
export const page = <T>(
  list: string,
  rows: Row[],
  limit: number,
  keyOf: (row: Row) => (string | number)[],
  out: (row: Row) => T,
): Page<T> => {
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(out),
    next_cursor: hasMore && last ? encodeCursor(list, keyOf(last)) : null,
    prev_cursor: null,
    has_more: hasMore,
  };
};

export interface ListQuery {
  limit: number;
  cursor?: string | undefined;
}

/** One audited transaction; a `stop()` inside it becomes the refusal it carries. */
export const audited =
  (database: Database) =>
  async <T>(
    context: AuditContext,
    fn: Parameters<typeof withAuditedAdminTx<T>>[2],
  ): Promise<Result<T>> => {
    try {
      return { ok: true, value: await withAuditedAdminTx(database, context, fn) };
    } catch (error) {
      if (error instanceof Stop) return error.refusal;
      throw error;
    }
  };

const SUPER_ADMIN_ROLE = 'super_admin';
/** The longest bell title the console shows. */
const TITLE_MAX = 120;

/**
 * Leaves one `admin_notifications` row for each active global super admin, in the caller's
 * transaction (GAP-MOD02-19, GAP-MOD02-25). Returns their ids, for the live event after commit.
 */
export const notifySuperAdmins = async (
  tx: Tx,
  note: { type: string; title: string; body: string | null; link: string; dedupeKey: string },
): Promise<string[]> => {
  const admins = (await tx.execute(sql`
    SELECT DISTINCT u.id::text AS id FROM admin_users u
      JOIN admin_user_roles g ON g.admin_id = u.id
      JOIN admin_roles r ON r.id = g.role_id
     WHERE u.status = 'active' AND r.key = ${SUPER_ADMIN_ROLE} AND g.scope_kind = 'global'
       AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())`)) as unknown as {
    id: string;
  }[];
  const ids = admins.map((admin) => admin.id);
  if (ids.length === 0) return ids;
  // Whole characters, so an emoji or accent is never cut in half.
  const title = [...note.title].slice(0, TITLE_MAX).join('');
  const dedupe = `${note.dedupeKey}:${new Date().toISOString()}`;
  await tx.execute(sql`
    INSERT INTO admin_notifications (admin_id, type, priority, title, body, link, dedupe_key)
    VALUES ${sql.join(
      ids.map(
        (adminId) => sql`(${adminId}::uuid, ${note.type}, 1, ${title}, ${note.body}, ${note.link},
          ${dedupe})`,
      ),
      sql`, `,
    )}`);
  return ids;
};
