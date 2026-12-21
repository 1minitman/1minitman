import { sql, type SQL } from 'drizzle-orm';

// 1MM-DB-06 §5 row 9 (P-0735, TRX-513; GAP-MOD13-26): a safety check-in's coarse location is kept
// "30 days after the meet-up", then deleted by `safety.location.purge` (daily). One predicate for
// the job that deletes it and for A36's `checkin_locations_overdue` check that counts what the job
// has not reached (coordinator, 21 Dec 2026), so the two cannot drift. The period is policy text
// from DB-06 (as the retention registry's), never a setting; it runs from `meetups.starts_at`, the
// conservative reading (coordinator).
//
// Two holds keep a location past its period:
// - a legal hold on the member, pending approval or live (`has_legal_hold('user', …)`), as for
//   every retention and erasure job [DB-06 §6];
// - an escalation of the check-in that is still being worked (open, acknowledged, member or
//   authorities contacted). The location is the safety desk's evidence of where the member was when
//   the check-in was missed or help was asked; DB-06 keeps evidence of an open safety matter, and it
//   goes once the escalation is resolved or marked a false alarm (coordinator, 21 Dec 2026).
// A held row is neither deleted nor counted as overdue.

/** DB-06 §5 row 9: "30 days after the meet-up". */
export const CHECKIN_LOCATION_DAYS = 30;

/** `safety_escalations.status` values of an escalation still being worked. */
export const OPEN_ESCALATION_STATUSES = [
  'open',
  'acknowledged',
  'contacted_member',
  'contacted_authorities',
] as const;

/** As a PostgreSQL array literal, bound as a parameter. */
const openStatuses = `{${OPEN_ESCALATION_STATUSES.join(',')}}`;

/**
 * The check-ins whose location is past its period and not held: a subquery to use as a FROM item,
 * one row (`id`, `user_id`) per check-in. `graceDays` widens the period (A36's check allows one
 * daily run).
 *
 * The period's part is a MATERIALIZED step planned on its own: exactly the shape that reads
 * `idx_checkins_location_kept` (0213), whatever the holds cost. Folded into one WHERE with the
 * holds, the planner may leave that index once the table holds other rows (#714's review). The
 * holds are applied to what it returns.
 */
export const expiredCheckinLocations = ({ graceDays = 0 }: { graceDays?: number } = {}): SQL =>
  sql`(WITH due AS MATERIALIZED (
         SELECT c.id, c.user_id FROM safety_checkins c JOIN meetups m ON m.id = c.meetup_id
          WHERE c.last_coarse_location IS NOT NULL
            AND m.starts_at < now() - make_interval(days => ${CHECKIN_LOCATION_DAYS + graceDays}::int))
       SELECT due.id, due.user_id FROM due
        WHERE NOT has_legal_hold('user', due.user_id)
          AND NOT EXISTS (SELECT 1 FROM safety_escalations e
                           WHERE e.checkin_id = due.id AND e.status = ANY(${openStatuses}::text[])))`;
