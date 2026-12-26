import type { Database } from '@1minitman/db';
import { defineJob } from '../platform/job';

/** The config key of the purge age, and its bounds (migration 0018; TRX-101, GAP-MOD03-14). */
export const PURGE_DAYS_KEY = 'auth.onboarding_purge_days';
export const PURGE_DAYS_MIN = 7;
export const PURGE_DAYS_MAX = 365;

/** Accounts considered per pass; each one is purged in its own short transaction. */
export const ONBOARDING_PURGE_BATCH = 100;

/** The audit row of one purge (actor `system`): no personal data, only the deleted account's id. */
export const ONBOARDING_PURGE_ACTION = 'auth.onboarding.purge';
export const ONBOARDING_PURGE_TARGET = 'user';

export interface OnboardingPurgeOutcome {
  /** The age in days, or null when the key is empty and nothing is purged. */
  days: number | null;
  purged: number;
  /** Consent records kept under a pseudonym (GAP-MOD03-21). */
  consentsKept: number;
  /** Accounts that left onboarding between the scan and their purge, and were left alone. */
  skipped: number;
}

/**
 * The purge age from `remote_config`. An empty value (JSON null) means "purge nothing"; any other
 * value outside the key's bounds is refused, so a bad edit can never purge a sign-up in progress.
 */
export const parsePurgeDays = (value: unknown): number | null => {
  if (value === null) return null;
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= PURGE_DAYS_MIN &&
    value <= PURGE_DAYS_MAX
  ) {
    return value;
  }
  throw new Error(`${PURGE_DAYS_KEY} must be empty or a whole number of days from 7 to 365`);
};

const purgeDays = async (database: Database): Promise<number | null> => {
  const rows = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${PURGE_DAYS_KEY}`;
  if (rows.length === 0) throw new Error(`${PURGE_DAYS_KEY} is missing`);
  return parsePurgeDays(rows[0]!.value);
};

const NOT_IN_ONBOARDING = '55000';
const NO_SUCH_ACCOUNT = 'P0002';

/**
 * Deletes every account still in `onboarding` `auth.onboarding_purge_days` after it was created
 * (TRX-131 (2), [TR §16.1]). Each account goes through `purge_onboarding_user()` (migration 0022,
 * GAP-MOD03-21): its consent records stay for 6 years under one fresh pseudonym, everything else
 * of the account cascades or loses its link. The same transaction writes one audit row, actor
 * `system`, holding the account's id and the number of consents kept, nothing personal.
 *
 * An account that finished onboarding, or was deleted, between the scan and its purge is refused
 * by the function and skipped. A second run finds nothing left to do.
 */
export const purgeOnboardingAccounts = async (
  database: Database,
  {
    batchSize = ONBOARDING_PURGE_BATCH,
    signal,
    onlyUsers,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    /** Tests only: consider these accounts and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<OnboardingPurgeOutcome> => {
  const outcome: OnboardingPurgeOutcome = {
    days: await purgeDays(database),
    purged: 0,
    consentsKept: 0,
    skipped: 0,
  };
  if (outcome.days === null) return outcome;
  const scope = onlyUsers ? [...onlyUsers] : null;
  const done = new Set<string>();
  for (;;) {
    if (signal?.aborted) break;
    const due = await database.sql<{ id: string }[]>`
      SELECT id FROM users
       WHERE status = 'onboarding'
         -- P-1058 (TRX-834): never a member under a legal hold (the function refuses one too).
         AND NOT has_legal_hold('user', id)
         AND created_at <= now() - make_interval(days => ${outcome.days})
         AND NOT (id = ANY(${[...done]}::uuid[]))
         AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
       ORDER BY created_at, id
       LIMIT ${batchSize}`;
    for (const { id } of due) {
      if (signal?.aborted) break;
      done.add(id);
      try {
        const kept = await database.sql.begin(async (tx) => {
          const [row] = await tx<{ kept: number }[]>`SELECT purge_onboarding_user(${id}) AS kept`;
          await tx`
            INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
            VALUES ('system', ${ONBOARDING_PURGE_ACTION}, ${ONBOARDING_PURGE_TARGET}, ${id},
                    '{"status":"onboarding"}'::jsonb,
                    jsonb_build_object('consents_kept', ${row!.kept}::int))`;
          return row!.kept;
        });
        outcome.purged += 1;
        outcome.consentsKept += kept;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== NOT_IN_ONBOARDING && code !== NO_SUCH_ACCOUNT) throw error;
        outcome.skipped += 1;
      }
    }
    if (due.length < batchSize) break;
  }
  return outcome;
};

/**
 * `auth.onboarding.purge` (MOD-03-WRK-01; TRX-131 (2), TRX-141, GAP-MOD03-05, GAP-MOD03-21): daily
 * at 03:45, destructive and never run on demand (migration 0018). Deletes accounts left in
 * onboarding for `auth.onboarding_purge_days` (30; owner, 9 Dec 2026); an empty value purges
 * nothing.
 */
export const authOnboardingPurge = defineJob({
  name: 'auth.onboarding.purge',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await purgeOnboardingAccounts(database, signal ? { signal } : {});
    if (outcome.days === null) {
      logger.info('onboarding purge off: auth.onboarding_purge_days is empty');
      return;
    }
    logger.info('onboarding accounts purged', {
      purged: outcome.purged,
      consents_kept: outcome.consentsKept,
      skipped: outcome.skipped,
    });
  },
});
