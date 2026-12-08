import { adminSessions } from '@1minitman/db/schema';
import { and, gt, isNull } from 'drizzle-orm';
import { ADMIN_SESSION_ABSOLUTE_MS } from '../domain/session';

/**
 * A session that can still be used at `at`: not revoked, inside its idle window and before its
 * absolute end.
 *
 * The last condition adds nothing to the answer and everything to the plan (GAP-MOD01-25). A
 * session that ends by time keeps `revoked_at` empty, so "not revoked" matches most of the table
 * and the partial index on it grows with the table. The table's CHECK holds
 * `expires_at <= created_at + 8 h`, so a session that has not reached `expires_at` was created
 * less than eight hours before `at`. Saying so lets the planner bound every live query by
 * `created_at`, which the indexes of migration 0010 lead with or follow `admin_id` with: a live
 * list reads eight hours of sessions, never the history.
 *
 * `ADMIN_SESSION_ABSOLUTE_MS` must never be less than the eight hours of that CHECK: a shorter
 * window here would drop sessions that are still live. If the absolute length ever changes, the
 * CHECK and the constant change together.
 */
export const liveSessionAt = (at: Date) =>
  and(
    isNull(adminSessions.revokedAt),
    gt(adminSessions.idleExpiresAt, at),
    gt(adminSessions.expiresAt, at),
    gt(adminSessions.createdAt, new Date(at.getTime() - ADMIN_SESSION_ABSOLUTE_MS)),
  );
