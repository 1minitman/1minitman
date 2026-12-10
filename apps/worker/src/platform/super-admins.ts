import type { QuerySql } from '@1minitman/db';

/** A console notification to the super admins (GAP-MOD02-33, GAP-MOD02-35, TRX-153). */
export interface SuperAdminNote {
  /** `admin_notifications.type`: the console words the bell by type. */
  type: string;
  /** An identifier, not copy (as `job.failed` and `chain.broken`). At most 120 characters. */
  title: string;
  /** A console route. */
  link: string;
  /** One row per admin and key: a second call with the same key writes nothing. */
  dedupeKey: string;
}

/**
 * One priority-1 bell row for each active admin with a live global `super_admin` grant that is
 * not break-glass: the recipients `superAdminRecipients` names for the API (`packages/db`), in
 * one statement, on the worker's pool or inside the caller's transaction. Returns how many rows were written.
 */
export const notifySuperAdmins = async (sql: QuerySql, note: SuperAdminNote): Promise<number> => {
  const title = [...note.title].slice(0, 120).join('');
  const rows = await sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT g.admin_id, ${note.type}, 1, ${title}, ${note.link}, ${note.dedupeKey}
      FROM admin_user_roles g
      JOIN admin_roles r ON r.id = g.role_id AND r.key = 'super_admin'
      JOIN admin_users u ON u.id = g.admin_id
     WHERE u.status = 'active' AND NOT u.is_break_glass AND g.scope_kind = 'global'
       AND NOT g.is_break_glass AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > now())
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return rows.length;
};
