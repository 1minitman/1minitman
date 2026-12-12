import { enqueueNotification, withWorkerTx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { defineJob } from '../platform/job';

// MOD-07-WRK-01 (P-0435, TRX-239): `quota.reset`, hourly (MOD-07 plan §4.2): "N10 to capped
// members, at most once a day, 18:00 local". Each hour it finds the members for whom it is now
// 18:00 in their own zone, who have a daily cap (`daily_spec_cap` of their role) and who reached it
// on the previous local day (GAP-MOD07-27, coordinator, 12 Dec 2026), and queues N10 (`{count}`: today's cap) with the key
// `n10:{user_id}:{local_date}`, so a rerun in the same hour sends nothing twice. The cap itself
// resets by its local-day key: nothing is deleted here.

export const QUOTA_RESET_JOB = 'quota.reset';
export const N10_TEMPLATE = 'N10';
/** The local hour N10 goes out. */
export const N10_LOCAL_HOUR = 18;

/**
 * The member's zone as `memberLocalDay` (MOD-07-API-04) chooses it: the profile's, else the
 * country's, else UTC; a zone PostgreSQL does not know is skipped the same way.
 */
const MEMBER_ZONE = sql`COALESCE(
  (SELECT p.timezone WHERE p.timezone IN (SELECT name FROM pg_timezone_names)),
  (SELECT c.timezone_default WHERE c.timezone_default IN (SELECT name FROM pg_timezone_names)),
  'UTC')`;

export interface DueMember extends Record<string, unknown> {
  user_id: string;
  local_date: string;
  /** Today's cap: the specs ready again (N10's `{count}`). */
  count: number;
}

export interface QuotaResetOptions {
  now?: () => Date;
  /** Tests only: limit the run to these members, as the suites share one database. */
  onlyUsers?: string[];
}

export const createQuotaReset = (deps: QuotaResetOptions = {}) =>
  defineJob({
    name: QUOTA_RESET_JOB,
    async handle(_payload, { database, logger }) {
      const at = (deps.now ?? (() => new Date()))().toISOString();
      const scope = deps.onlyUsers ? sql`AND u.id IN (${onlyIn(deps.onlyUsers)})` : sql``;
      const due = await withWorkerTx(database, (tx) =>
        tx.execute<DueMember>(sql`
          WITH zoned AS (
            SELECT u.id, daily_spec_cap(u.role) AS cap,
                   (${at}::timestamptz AT TIME ZONE ${MEMBER_ZONE}) AS local_now
              FROM users u
              LEFT JOIN profiles p ON p.user_id = u.id
              LEFT JOIN countries c ON c.iso2 = u.country
             WHERE u.status = 'active' AND daily_spec_cap(u.role) IS NOT NULL ${scope})
          SELECT z.id::text AS user_id, (z.local_now::date)::text AS local_date, z.cap AS count
            FROM zoned z
            JOIN usage_counters uc
              ON uc.user_id = z.id AND uc.metric = 'specs_viewed' AND uc.period_kind = 'day'
             AND uc.period_start = z.local_now::date - 1
           WHERE extract(hour FROM z.local_now) = ${N10_LOCAL_HOUR}
             AND uc.limit_snapshot IS NOT NULL AND uc.count >= uc.limit_snapshot`),
      );
      let queued = 0;
      for (const member of due) {
        const written = await withWorkerTx(database, (tx) =>
          enqueueNotification(tx, {
            templateCode: N10_TEMPLATE,
            recipient: { kind: 'member', userId: member.user_id },
            params: { count: Number(member.count) },
            dedupeKey: `n10:${member.user_id}:${member.local_date}`,
          }),
        );
        if (written.ids.length > 0) queued += 1;
      }
      logger.info('daily specs reset notices queued', { due: due.length, queued });
    },
  });

export const quotaReset = createQuotaReset();

/** `$1::uuid, $2::uuid, …` for a test's member list; never empty (an empty list matches no one). */
const onlyIn = (ids: string[]): SQL =>
  ids.length === 0
    ? sql`NULL::uuid`
    : sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
