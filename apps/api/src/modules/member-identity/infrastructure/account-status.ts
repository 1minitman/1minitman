import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { AccountStatus, AccountStatusReader } from '../../../platform/auth';

/**
 * `users.status` for the member guard (GAP-MOD03-62, GAP-MOD03-63): one primary-key read per
 * guarded request, never cached, so a status change bites on the next call. `users` has no
 * row-level security, so no member transaction is needed. A soft-deleted row counts as `deleted`.
 */
export const postgresAccountStatus = (database: Database): AccountStatusReader => ({
  async statusOf(memberId) {
    const [row] = await database.db.execute<{ status: AccountStatus; gone: boolean }>(sql`
      SELECT status::text AS status, deleted_at IS NOT NULL AS gone
        FROM users WHERE id = ${memberId}::uuid`);
    if (!row) return null;
    return row.gone ? 'deleted' : row.status;
  },
});
