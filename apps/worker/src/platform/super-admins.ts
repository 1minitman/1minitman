import { superAdminRecipientsSql, type QuerySql } from '@1minitman/db';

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
  /** 1 (high, the default) or 2, as `vendor.recovered` (P-1087). */
  priority?: 1 | 2;
}

/**
 * One bell row (priority 1 unless the note says 2) for each super admin `superAdminRecipientsSql` names (`packages/db`,
 * GAP-MOD02-39): the API's recipients, from the same SQL template on this driver's tag, in one statement, on the worker's
 * pool or inside the caller's transaction. Returns how many rows were written.
 */
export const notifySuperAdmins = async (sql: QuerySql, note: SuperAdminNote): Promise<number> => {
  const title = [...note.title].slice(0, 120).join('');
  const rows = await sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT r.admin_id::uuid, ${note.type}, ${note.priority ?? 1}::smallint, ${title}, ${note.link},
           ${note.dedupeKey}
      FROM (${superAdminRecipientsSql(sql)}) AS r
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return rows.length;
};
