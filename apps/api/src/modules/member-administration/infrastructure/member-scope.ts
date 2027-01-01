import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { adminScopes, scopeAllows } from '../../admin-access';

/** What a member offers for scope matching: `users.country` and `profiles.city_id` as text. */
interface ScopeRow extends Record<string, unknown> {
  country: string | null;
  city_id: number | null;
  status: string;
  deleted_at: Date | string | null;
}

/**
 * Rule 2 for one member (MOD-05 plan §4.3; [ADM §1.1]): true when `adminId` holds `permission`
 * now in a scope that covers the member: global, the member's country (`users.country`) or city
 * (`profiles.city_id`, which a city grant names by id). False for an unknown or erased member
 * (`status = 'deleted'` or `deleted_at` set) and outside every scope; callers answer false with
 * 404 `not_found`, never 403, so scope cannot be probed.
 *
 * The member's row is read in `tx` when one is given (the caller's transaction, so the check and
 * the change see the same row), else on `database`. The admin's scopes are always read on
 * `database` (`adminScopes`), as the pipeline reads them.
 */
export const memberInScope = async (
  database: Database,
  adminId: string,
  permission: string,
  memberId: string,
  tx?: Tx,
): Promise<boolean> =>
  (await memberScope(database, adminId, permission, memberId, tx)) === 'in_scope';

/**
 * `memberInScope` with the reason it is false (MOD-05-API-03b): `not_found` for an unknown or
 * erased member, `out_of_scope` for one outside every scope of `permission`. Only an audit row
 * may record the difference (the denied reveal); an answer never shows it.
 */
export const memberScope = async (
  database: Database,
  adminId: string,
  permission: string,
  memberId: string,
  tx?: Tx,
): Promise<'in_scope' | 'out_of_scope' | 'not_found'> => {
  const reader = tx ?? database.db;
  const [row] = await reader.execute<ScopeRow>(sql`
    SELECT u.country::text AS country, p.city_id, u.status::text AS status, u.deleted_at
      FROM users u
      LEFT JOIN profiles p ON p.user_id = u.id
     WHERE u.id = ${memberId}::uuid`);
  if (!row || row.status === 'deleted' || row.deleted_at !== null) return 'not_found';
  const target = { country: row.country, city: row.city_id === null ? null : String(row.city_id) };
  return scopeAllows(await adminScopes(database, adminId, permission, tx), target, adminId)
    ? 'in_scope'
    : 'out_of_scope';
};
