import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { adminScopes, scopeAllows } from '../../admin-access';
import type { MemberScope } from '../application/member-actions-ports';

/**
 * Rule 2 for one member: the scopes the admin holds `permission` in, against the member's country
 * and city. False for an unknown or erased member. MOD-05-API-01 (P-0393) adds the shared
 * `memberInScope`; this adapter moves onto it when that lands.
 */
export const postgresMemberScope = (database: Database): MemberScope => ({
  async inScope(adminId, permission, memberId) {
    const [member] = await database.db.execute<{ country: string | null; city: string | null }>(sql`
      SELECT u.country::text AS country, p.city_id::text AS city
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ${memberId}::uuid AND u.status <> 'deleted'`);
    if (!member) return false;
    return scopeAllows(await adminScopes(database, adminId, permission), member, adminId);
  },
});
