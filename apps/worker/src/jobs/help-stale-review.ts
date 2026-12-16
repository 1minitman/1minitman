import type { Database } from '@1minitman/db';
import { defineJob } from '../platform/job';
import { uuidList } from '../web-uploads/storage';

// `help.stale_review` (MOD-14-WRK-01, P-0567; TRX-352; plan §4.2, [TR §11] W14; coordinator,
// 15 Dec 2026): daily, not destructive, may be run now (baseline catalogue). Counts the published
// help articles whose `last_reviewed_at` is older than `help.stale_review_days` (180; bounds
// 30–730) and records the count: one log line and one audit row (actor `system`), counts only.
// The review list itself is A28's query over `idx_help_stale` (GAP-MOD14-38); nothing is changed.

export const STALE_DAYS_KEY = 'help.stale_review_days';
export const STALE_DAYS_MIN = 30;
export const STALE_DAYS_MAX = 730;
/** Used when the key is missing or outside its bounds: the seeded 180 days. */
export const STALE_DAYS_FALLBACK = 180;

export const HELP_STALE_ACTION = 'help.stale_review';
export const HELP_STALE_TARGET = 'help_articles';

/** The age in days, or null when the value is not a whole number within 30–730. */
export const parseStaleDays = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= STALE_DAYS_MIN &&
  value <= STALE_DAYS_MAX
    ? value
    : null;

export interface StaleReviewOutcome {
  days: number;
  /** True when the config value was missing or refused and the fallback was used. */
  fallback: boolean;
  stale: number;
}

export const countStaleArticles = async (
  database: Database,
  {
    onlyIds,
  }: {
    /** Tests only: count these articles and no others (the suites share a database). */
    onlyIds?: readonly string[];
  } = {},
): Promise<StaleReviewOutcome> => {
  const [config] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${STALE_DAYS_KEY}`;
  const parsed = parseStaleDays(config?.value);
  const days = parsed ?? STALE_DAYS_FALLBACK;
  const scope = uuidList(onlyIds);
  const [row] = await database.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM help_articles
     WHERE status = 'published'
       AND last_reviewed_at < now() - make_interval(days => ${days}::int)
       AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))`;
  const stale = row?.n ?? 0;
  await database.sql`
    INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
    VALUES ('system', ${HELP_STALE_ACTION}, ${HELP_STALE_TARGET}, NULL,
            jsonb_build_object('stale', ${stale}::int, 'days', ${days}::int))`;
  return { days, fallback: parsed === null, stale };
};

export const helpStaleReview = defineJob({
  name: 'help.stale_review',
  async handle(_payload, { database, logger }) {
    const outcome = await countStaleArticles(database);
    if (outcome.fallback) {
      logger.warn('help.stale_review_days missing or out of bounds: 180 days used', {
        days: outcome.days,
      });
    }
    logger.info('help articles due for review', { stale: outcome.stale, days: outcome.days });
  },
});
