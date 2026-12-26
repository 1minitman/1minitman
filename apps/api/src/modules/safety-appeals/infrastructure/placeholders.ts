import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { CreditPort, LiftPort } from '../application/ports';

/**
 * PLACEHOLDER (GAP-MOD09-56): MOD-05's lift and unban commands (#395, #403) are not on `develop`,
 * so overturning a restriction, suspension or ban answers 503 `dependency_unavailable` and the
 * transaction rolls back. Swap this for an adapter over MOD-05's commands when they merge.
 */
export const unavailableLift: LiftPort = {
  lift() {
    return Promise.reject(
      new ProblemError(
        'dependency_unavailable',
        {
          detail: 'Lifting a sanction from an appeal is not available yet.',
        },
        { expected: true },
      ),
    );
  },
};

/**
 * PLACEHOLDER (GAP-MOD09-57) until MOD-10-API-09. `owedDays` counts the whole days of the window
 * that overlap any of the member's subscription periods (a subscription is never on the free
 * plan), rounded up, so it errs toward owing; `credit` books nothing and answers 503. An
 * overturn that owes days therefore never goes through without its credit (coordinator, 14 Dec
 * 2026); one that owes none needs no credit.
 */
export const pendingCredits: CreditPort = {
  async owedDays(tx: Tx, window) {
    const [row] = await tx.execute<{ days: number }>(sql`
      SELECT COALESCE(ceil(sum(EXTRACT(EPOCH FROM (
               LEAST(s.current_period_end, ${window.endsAt}::timestamptz)
               - GREATEST(s.current_period_start, ${window.startsAt}::timestamptz))) / 86400)), 0)::int
             AS days
        FROM subscriptions s
       WHERE s.user_id = ${window.memberId}::uuid
         AND s.current_period_start < ${window.endsAt}::timestamptz
         AND s.current_period_end > ${window.startsAt}::timestamptz`);
    return row?.days ?? 0;
  },
  credit() {
    return Promise.reject(
      new ProblemError(
        'dependency_unavailable',
        {
          detail: 'Paid days owed for this sanction cannot be credited yet.',
        },
        { expected: true },
      ),
    );
  },
};
