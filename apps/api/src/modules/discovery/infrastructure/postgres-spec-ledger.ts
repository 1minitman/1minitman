import { spendSpecView, withMemberTx, type Database } from '@1minitman/db';
import { MEMBER_ROLES, type MemberRole } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import type { SpecViewLedger } from '../application/spec-quota';
import { memberLocalDay } from './member-local-day';

// The durable side of the spec-view quota (MOD-07-API-03, P-0429): `usage_counters`
// (`specs_viewed`, period = the member's local day) through `spend_spec_view()` and
// `daily_spec_cap()`, as the member API login with `app.user_id` set.
//
// "First reaction to this target today" needs no new column: `reactions` keeps one row per
// (actor, target), and `record_reaction()` sets its `created_at` to now() on every reaction
// (insert or upsert); Undo and Rewind leave it alone. So the actor already reacted to the target
// this local day exactly when that row exists and its `created_at` falls in the actor's local day,
// computed by the same `memberLocalDay` as the day being spent.

export const postgresSpecLedger = (database: Database): SpecViewLedger => ({
  read: (memberId, localDay) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ used: number; lim: number | null }>(sql`
        SELECT daily_spec_cap(u.role) AS lim,
               coalesce((SELECT c.count FROM usage_counters c
                          WHERE c.user_id = u.id AND c.metric = 'specs_viewed'
                            AND c.period_start = ${localDay}::date), 0) AS used
          FROM users u WHERE u.id = ${memberId}::uuid`);
      if (!row) throw new Error('quota read for an unknown member');
      return { used: Number(row.used), limit: row.lim === null ? null : Number(row.lim) };
    }),

  async reactedOn(tx, actorId, targetId, localDay) {
    // The pair lock `record_reaction()` takes (re-entrant within the transaction): two first
    // reactions of the pair at once are serialised, so the second sees the first and spends nothing.
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(
        LEAST(${actorId}::uuid, ${targetId}::uuid)::text || ':' ||
        GREATEST(${actorId}::uuid, ${targetId}::uuid)::text, 0))`);
    const [row] = await tx.execute<{ at: string }>(sql`
      SELECT to_json(created_at) #>> '{}' AS at FROM reactions
       WHERE actor_id = ${actorId}::uuid AND target_id = ${targetId}::uuid`);
    if (!row) return false;
    return (await memberLocalDay(tx, actorId, new Date(row.at))) === localDay;
  },

  async spend(tx, memberId, localDay) {
    const result = await spendSpecView(tx, { memberId, localDay });
    // The guard read the account a moment ago: an account gone mid-request is a fault.
    if (!result.ok) throw new Error('spec view spent by an unknown member');
    return { allowed: result.allowed, used: result.used, limit: result.limit };
  },

  async role(tx, memberId) {
    const [row] = await tx.execute<{ role: string }>(sql`
      SELECT role::text AS role FROM users WHERE id = ${memberId}::uuid`);
    const role = row?.role;
    if (!role || !(MEMBER_ROLES as readonly string[]).includes(role)) {
      throw new Error('a member role that is not readable');
    }
    return role as MemberRole;
  },
});
