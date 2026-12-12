import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { csvField, guardCell } from './audit-file';

// The member directory export ([ADM A09] "export selected", MOD-05-API-02, P-0396; TRX-211,
// GAP-MOD05-08): the directory's columns for the members an admin selected, after the approval.
// No contact details at all (no email, no phone, not even masked), no birth date (age only), no
// names: the same columns the directory shows (rule 3).

/** `admin_exports.module` and `kind` of a member export. */
export const MEMBERS_MODULE = 'A09';
export const MEMBERS_KIND = 'members';
/** The ceiling of `admin.bulk_action_max` (migration 0055): a request never selects more. */
export const MEMBERS_EXPORT_MAX = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The member ids a claim's `filters` names (`{"member_ids": [...]}`), or null when they are not
 * 1 to 50 distinct uuids: the API wrote them, so anything else is a corrupt row, refused.
 */
export const memberIdsOf = (filters: Record<string, unknown>): string[] | null => {
  const ids = filters.member_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MEMBERS_EXPORT_MAX) return null;
  if (!ids.every((id): id is string => typeof id === 'string' && UUID.test(id))) return null;
  return new Set(ids).size === ids.length ? ids : null;
};

export const MEMBERS_EXPORT_COLUMNS = [
  'member_id_last8',
  'nickname',
  'age',
  'tier',
  'plan',
  'status',
  'verified',
  'country',
  'city',
  'signed_up_at',
  'last_active_at',
  'onboarding_step',
  'restrictions',
  'open_reports',
  'erased_at',
] as const;

export type MemberExportRow = {
  id: string;
  nickname: string | null;
  age: number | null;
  role: string;
  plan: string;
  status: string;
  verified: boolean;
  country: string | null;
  city: string | null;
  signed_up_at: string;
  last_active_at: string | null;
  onboarding_step: number;
  restrictions: string[];
  open_reports: boolean;
  erased_at: string | null;
};

/** The selected members, newest first; a member erased or gone in between is simply absent. */
export const readMembers = async (
  database: Database,
  ids: readonly string[],
): Promise<MemberExportRow[]> => {
  const rows = await database.db.execute<MemberExportRow>(sql`
    SELECT u.id::text AS id, p.nickname,
           CASE WHEN p.birth_date IS NULL THEN NULL
                ELSE extract(year FROM age(current_date, p.birth_date))::int END AS age,
           u.role::text AS role, u.plan::text AS plan, u.status::text AS status,
           u.is_verified AS verified, u.country::text AS country, c.name AS city,
           to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS signed_up_at,
           to_char(u.last_active_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_active_at,
           u.onboarding_step,
           ARRAY(SELECT r.kind::text FROM account_restrictions r
                  WHERE r.user_id = u.id AND r.lifted_at IS NULL
                    AND (r.ends_at IS NULL OR r.ends_at > now()) ORDER BY r.kind) AS restrictions,
           EXISTS (SELECT 1 FROM reports rp WHERE rp.reported_user_id = u.id
                     AND rp.status IN ('open','triaged','in_review')) AS open_reports,
           CASE WHEN u.status = 'deleted' THEN
             (SELECT to_char(d.executed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                FROM account_deletions d WHERE d.user_id = u.id AND d.executed_at IS NOT NULL
               ORDER BY d.executed_at DESC LIMIT 1) END AS erased_at
      FROM users u
      LEFT JOIN profiles p ON p.user_id = u.id
      LEFT JOIN cities c ON c.id = p.city_id
     WHERE u.id = ANY(${`{${ids.join(',')}}`}::uuid[])
     ORDER BY u.created_at DESC, u.id DESC`);
  return [...rows];
};

/** Every text cell gets the formula guard (TRX-118): nicknames and city names are typed. */
const cell = (value: string) => csvField(guardCell(value));
const line = (cells: readonly string[]) => `${cells.map(cell).join(',')}\r\n`;

/** The file and its row count (members; the header is not counted). */
export const membersCsv = (
  rows: readonly MemberExportRow[],
): { text: string; rowCount: number } => {
  let text = line(MEMBERS_EXPORT_COLUMNS);
  for (const row of rows) {
    text += line([
      row.id.slice(-8),
      row.nickname ?? '',
      row.age === null ? '' : String(row.age),
      row.role,
      row.plan,
      row.status,
      row.verified ? 'yes' : 'no',
      row.country ?? '',
      row.city ?? '',
      row.signed_up_at,
      row.last_active_at ?? '',
      String(row.onboarding_step),
      row.restrictions.join(' '),
      row.open_reports ? 'yes' : 'no',
      row.erased_at ?? '',
    ]);
  }
  return { text, rowCount: rows.length };
};

/** `members/{export_id}.csv`: one key per export, so a retry replaces the same object. */
export const membersExportKey = (exportId: string) => `members/${exportId}.csv`;
