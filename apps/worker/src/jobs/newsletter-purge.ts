import type { Database } from '@1minitman/db';
import { defineJob, type RetentionOutput } from '../platform/job';

// `newsletter.purge` (MOD-11-API-07, P-0559; TRX-344; MOD-11 plan §4.2; [TR §11]; DB-06): daily
// at 03:30 (0033), destructive and never run on demand. Deletes website newsletter subscribers
// left unconfirmed for `newsletter.unconfirmed_purge_days` (7) since their last confirmation
// e-mail, and those unsubscribed for `newsletter.unsubscribed_purge_days` (30). Bounced and
// complained rows stay, so their suppression holds (GAP-MOD11-79, owner and legal). One audit
// row per run, actor `system`, with the counts only: no address, hash or token.

export const UNCONFIRMED_DAYS_KEY = 'newsletter.unconfirmed_purge_days';
export const UNSUBSCRIBED_DAYS_KEY = 'newsletter.unsubscribed_purge_days';
/** The keys' bounds as 0007 seeds them; a value outside them is refused, never applied. */
export const DAY_BOUNDS = {
  [UNCONFIRMED_DAYS_KEY]: [1, 30],
  [UNSUBSCRIBED_DAYS_KEY]: [1, 90],
} as const;

export const NEWSLETTER_PURGE_BATCH = 500;
export const NEWSLETTER_PURGE_ACTION = 'newsletter.purge';

export interface NewsletterPurgeOutcome {
  unconfirmed: number;
  unsubscribed: number;
}

/** A purge age in days: a whole number within the key's bounds, else the run stops. */
export const parseDays = (key: keyof typeof DAY_BOUNDS, value: unknown): number => {
  const [min, max] = DAY_BOUNDS[key];
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new Error(`${key} must be a whole number of days from ${min} to ${max}`);
};

const daysOf = async (database: Database, key: keyof typeof DAY_BOUNDS) => {
  const rows = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${key}`;
  if (rows.length === 0) throw new Error(`${key} is missing`);
  return parseDays(key, rows[0]!.value);
};

/**
 * Deletes the due rows in batches, each in its own transaction, then writes the audit row. A
 * second run finds nothing to do. `onlyIds` is for tests only (the suites share a database).
 */
export const purgeNewsletter = async (
  database: Database,
  {
    batchSize = NEWSLETTER_PURGE_BATCH,
    signal,
    onlyIds,
  }: { batchSize?: number; signal?: AbortSignal; onlyIds?: readonly string[] } = {},
): Promise<NewsletterPurgeOutcome> => {
  const unconfirmedDays = await daysOf(database, UNCONFIRMED_DAYS_KEY);
  const unsubscribedDays = await daysOf(database, UNSUBSCRIBED_DAYS_KEY);
  const scope = onlyIds ? [...onlyIds] : null;
  const outcome: NewsletterPurgeOutcome = { unconfirmed: 0, unsubscribed: 0 };
  for (;;) {
    if (signal?.aborted) break;
    const removed = await database.sql<{ status: string }[]>`
      DELETE FROM newsletter_subscribers
       WHERE id IN (
         SELECT id FROM newsletter_subscribers
          WHERE ((status = 'pending'
                  AND coalesce(last_confirm_sent_at, created_at)
                      <= now() - make_interval(days => ${unconfirmedDays}))
              OR (status = 'unsubscribed'
                  AND unsubscribed_at <= now() - make_interval(days => ${unsubscribedDays})))
            AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
          LIMIT ${batchSize})
      RETURNING status::text AS status`;
    for (const row of removed) {
      if (row.status === 'pending') outcome.unconfirmed += 1;
      else outcome.unsubscribed += 1;
    }
    if (removed.length < batchSize) break;
  }
  if (outcome.unconfirmed + outcome.unsubscribed > 0) {
    await database.sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
      VALUES ('system', ${NEWSLETTER_PURGE_ACTION}, 'newsletter_subscribers', NULL, NULL,
              jsonb_build_object('unconfirmed', ${outcome.unconfirmed}::int,
                                 'unsubscribed', ${outcome.unsubscribed}::int))`;
  }
  return outcome;
};

export const newsletterPurge = defineJob({
  name: 'newsletter.purge',
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    const outcome = await purgeNewsletter(database, signal ? { signal } : {});
    logger.info('newsletter subscribers purged', { ...outcome });
    // P-1336 (GAP-MOD16-56): the subscribers deleted, unconfirmed and unsubscribed.
    return { rows_affected: { newsletter: outcome.unconfirmed + outcome.unsubscribed } };
  },
});
