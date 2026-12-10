import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from './client';
import { currentConsents } from './schema/analytics';
import type { Tx } from './transactions';

// MOD-18-DB-01: the consent read and the partition check for `analytics_events`.
//
//   hasAnalyticsConsent   an event is stored only while the member's current `analytics`
//                         consent is granted (`v_current_consents`; plan §4.3 rule 1)
//   partition coverage    `partitions.ensure` (MOD-00) makes this month's partition and the next
//                         two on the 1st; the check reports any of those three that is missing,
//                         and never creates one (GAP-MOD18-14)

/** A pool or a transaction: both run Drizzle queries. */
type Query = Db | Tx;

/**
 * True only when the member's latest `analytics` consent row is a grant. No row, or a later
 * withdrawal, is false. Reads the view, which is not limited by `consent_records`' RLS, so it
 * answers the same on the member, admin and worker logins.
 */
export const hasAnalyticsConsent = async (db: Query, userId: string): Promise<boolean> => {
  const [row] = await db
    .select({ action: currentConsents.action })
    .from(currentConsents)
    .where(and(eq(currentConsents.userId, userId), eq(currentConsents.kind, 'analytics')))
    .orderBy(desc(currentConsents.createdAt))
    .limit(1);
  return row?.action === 'granted';
};

/** The partitioned parent the check looks at. */
export const ANALYTICS_EVENTS_TABLE = 'analytics_events';

/**
 * Months the check covers: the current one and the next two, which is what `partitions.ensure`
 * makes each month (`MONTHS_AHEAD = 3` in `apps/worker/src/jobs/partitions-ensure.ts`;
 * GAP-MOD18-14). A larger number would report a month the job never makes as missing.
 */
export const ANALYTICS_PARTITION_MONTHS = 3;

export interface PartitionMonth {
  /** First day of the month, `YYYY-MM-01` (UTC). */
  month: string;
  /** The name `ensure_monthly_partitions` gives it: `analytics_events_pYYYYMM`. */
  partition: string;
  /** True when that table exists and is a partition of `analytics_events`. */
  present: boolean;
}

export interface PartitionCoverage {
  months: PartitionMonth[];
  /** The names of the months not present, in month order; empty when covered. */
  missing: string[];
}

/** First days of `count` months from the month of `now`, in UTC, as `YYYY-MM-01`. */
export const coveredMonths = (now: Date, count = ANALYTICS_PARTITION_MONTHS): string[] =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1)).toISOString().slice(0, 10),
  );

/** The partition name for a month, as `ensure_monthly_partitions` builds it. */
export const partitionName = (month: string, table = ANALYTICS_EVENTS_TABLE): string =>
  `${table}_p${month.slice(0, 4)}${month.slice(5, 7)}`;

/**
 * Which of this month's and the next two months' partitions exist (GAP-MOD18-14). Read only:
 * a missing month is reported, never created; events for it land in `analytics_events_default`
 * until `partitions.ensure` runs.
 */
export const analyticsPartitionCoverage = async (
  db: Query,
  now: Date = new Date(),
): Promise<PartitionCoverage> => {
  const months = coveredMonths(now);
  const rows = (await db.execute(sql`
    SELECT c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = ${ANALYTICS_EVENTS_TABLE}
       AND p.relnamespace = 'public'::regnamespace`)) as unknown as { name: string }[];
  const partitions = new Set(rows.map((row) => row.name));
  const covered = months.map((month) => {
    const partition = partitionName(month);
    return { month, partition, present: partitions.has(partition) };
  });
  return {
    months: covered,
    missing: covered.filter((month) => !month.present).map((month) => month.partition),
  };
};
