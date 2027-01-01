import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  AccountStatus,
  AccountStatusReader,
  SessionRevocationReader,
} from '../../../platform/auth';

/**
 * `users.status` for the member guard (GAP-MOD03-62, GAP-MOD03-63): one primary-key read per
 * guarded request, never cached, so a status change bites on the next call. `users` has no
 * row-level security, so no member transaction is needed. A soft-deleted row counts as `deleted`.
 *
 * P-1395 (TRX-1170): with the token's session the same query joins `sessions` on its primary key
 * (no row-level security either) and answers `session_ended` when that session is revoked, so the
 * database is the authority and the Redis deny list only the fast path. A session row that does
 * not exist is not ended here: app_api cannot delete sessions, and the cascade from a deleted
 * member leaves no `users` row, which already refuses.
 */
export const postgresAccountStatus = (database: Database): AccountStatusReader => ({
  async statusOf(memberId, sessionId) {
    const [row] = await database.db.execute<{
      status: AccountStatus;
      gone: boolean;
      ended: boolean;
    }>(sql`
      SELECT u.status::text AS status, u.deleted_at IS NOT NULL AS gone,
             s.revoked_at IS NOT NULL AS ended
        FROM users u
        LEFT JOIN sessions s ON s.id = ${sessionId ?? null}::uuid AND s.user_id = u.id
       WHERE u.id = ${memberId}::uuid`);
    if (!row) return null;
    if (row.gone) return 'deleted';
    return row.ended ? 'session_ended' : row.status;
  },
});

/** The realtime gateway's database check (P-1395): `sessions.revoked_at` by primary key. */
export const postgresSessionRevocation = (database: Database): SessionRevocationReader => ({
  async isRevoked(sessionId) {
    const [row] = await database.db.execute<{ revoked: boolean }>(sql`
      SELECT revoked_at IS NOT NULL AS revoked FROM sessions WHERE id = ${sessionId}::uuid`);
    return row?.revoked ?? false;
  },
});
