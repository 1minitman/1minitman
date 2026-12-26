import type { Database } from '@1minitman/db';
import { readWholeSetting } from '../config/settings';
import {
  jobFailedKey,
  postgresFailureNotifier,
  type FailureNotifier,
} from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { raiseStuckItems, STUCK_ITEM_HOURS } from '../platform/stuck-items';
import { billingBadgeRefunds } from '../billing/port-adapters';
import { createWorkerSystemRefunds } from '../billing/refund-request';
import {
  BADGE_REFUND_KEY_PREFIX,
  BadgePaymentError,
  type BadgeRefunds,
} from '../verification/badge-payment';

/** Applications considered per run; each one is settled on its own. */
export const BADGE_REFUND_BATCH = 100;

export const BADGE_REFUND_JOB = 'badge.refund';

export interface BadgeRefundOutcome {
  refunded: number;
  /** Of those, App Store purchases: the member is guided to Apple (OD-04). */
  guidedApple: number;
  /** `unknown_transaction`: logged, left with no refund_id for a person. */
  refused: number;
  /** The port threw something retryable: tried again next run. */
  failed: number;
  stopped: 'aborted' | null;
}

interface DueRow {
  id: string;
  transaction_id: string;
}

/**
 * `badge.refund` (MOD-06-WRK-02, P-0419; plan §4.2; rule 15; TRX-231). The review decision leaves
 * `refund_id` null on a `not_approved` application that is not fraud; this is the work queue.
 * Each one is refunded through the BadgePayment port with the application as the idempotency key,
 * then `refund_id` is stored only while it is still null, so a retry or a second worker can never
 * refund twice: the port returns the first refund, and the UPDATE changes nothing the second time.
 *
 * Never refunded (TRX-003: a re-verification reuses the original purchase and is never charged):
 * - an application a `reverification_requests` row links;
 * - an application whose purchase an earlier application of the member already holds (primary);
 * - a purchase that already has a refund under another key (no second refund of one payment).
 */
export const refundRefusedBadges = async (
  database: Database,
  refunds: BadgeRefunds,
  logger: Logger,
  {
    signal,
    onlyUsers,
    notifier,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' applications and no others (the suites share a database). */
    onlyUsers?: readonly string[];
    /** P-1086: `job.failed` for a stuck refund; absent, none is written (the job passes it). */
    notifier?: FailureNotifier;
  } = {},
): Promise<BadgeRefundOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const outcome: BadgeRefundOutcome = {
    refunded: 0,
    guidedApple: 0,
    refused: 0,
    failed: 0,
    stopped: null,
  };
  const scoped = () =>
    scope ? database.sql`AND a.user_id = ANY(${scope}::uuid[])` : database.sql``;
  // The work queue's rule, shared by the run and the stuck rule below.
  const owed = () => database.sql`
       a.status = 'not_approved' AND NOT a.is_fraud AND a.refund_id IS NULL
       AND a.payment_transaction_id IS NOT NULL
       ${scoped()}
       AND NOT EXISTS (SELECT 1 FROM reverification_requests r WHERE r.badge_application_id = a.id)
       AND NOT EXISTS (
         SELECT 1 FROM badge_applications e
          WHERE e.user_id = a.user_id AND e.payment_transaction_id = a.payment_transaction_id
            AND (e.started_at, e.id) < (a.started_at, a.id))
       AND NOT EXISTS (
         SELECT 1 FROM refunds f
          WHERE f.transaction_id = a.payment_transaction_id
            AND f.idempotency_key IS DISTINCT FROM ${BADGE_REFUND_KEY_PREFIX} || a.id::text
            AND f.status NOT IN ('failed', 'cancelled'))`;
  const due = await database.sql<DueRow[]>`
    SELECT a.id::text AS id, a.payment_transaction_id::text AS transaction_id
      FROM badge_applications a
     WHERE ${owed()}
     ORDER BY a.decided_at, a.id
     LIMIT ${BADGE_REFUND_BATCH}`;
  const refusedIds: string[] = [];
  for (const row of due) {
    if (signal?.aborted) {
      outcome.stopped = 'aborted';
      break;
    }
    let result;
    try {
      result = await refunds.refund({
        applicationId: row.id,
        transactionId: row.transaction_id,
        reason: 'badge_not_approved',
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const code = error instanceof BadgePaymentError ? error.code : 'unknown';
      if (code === 'unknown_transaction') {
        outcome.refused += 1;
        refusedIds.push(row.id);
        logger.error('badge refund refused', { application_id: row.id, code });
      } else {
        outcome.failed += 1;
        logger.warn('badge refund failed', { application_id: row.id, code });
      }
      continue;
    }
    const stored = await database.sql`
      UPDATE badge_applications SET refund_id = ${result.refundId}::uuid, updated_at = now()
       WHERE id = ${row.id}::uuid AND refund_id IS NULL`;
    if (stored.count > 0) {
      outcome.refunded += 1;
      if (result.guidedAppleStep) outcome.guidedApple += 1;
    }
  }
  // P-1086 (TRX-862; P-1082 #12): `unknown_transaction` alerts at once (no retry passes it); any
  // other refund still owed `jobs.stuck_item_hours` after its decision alerts then. Once per
  // application (`job.failed:badge.refund:<application id>`); each is still tried on every run.
  if (notifier && !outcome.stopped) {
    const hours = await readWholeSetting(database, STUCK_ITEM_HOURS);
    const stuck = await database.sql<{ id: string }[]>`
      SELECT a.id::text AS id FROM badge_applications a
       WHERE ${owed()}
         AND a.decided_at <= now() - make_interval(hours => ${hours}::int)
         AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                          WHERE n.dedupe_key = ${jobFailedKey(BADGE_REFUND_JOB, '')} || a.id::text)
       ORDER BY a.decided_at, a.id
       LIMIT ${BADGE_REFUND_BATCH}`;
    await raiseStuckItems(
      notifier,
      BADGE_REFUND_JOB,
      [...refusedIds, ...stuck.map((row) => row.id)],
      logger,
    );
  }
  return outcome;
};

export const createBadgeRefund = (options: { refunds: (database: Database) => BadgeRefunds }) =>
  defineJob({
    name: BADGE_REFUND_JOB,
    async handle(_payload, { database, logger, signal }) {
      const outcome = await refundRefusedBadges(database, options.refunds(database), logger, {
        ...(signal ? { signal } : {}),
        notifier: postgresFailureNotifier(database),
      });
      logger.info('badge.refund finished', { ...outcome });
    },
  });

/** The placeholder port until MOD-10's adapter (GAP-MOD06-23). */
export const badgeRefundsFromProcess = (database: Database): BadgeRefunds =>
  // P-0522 (TRX-310): MOD-10's refund over P-0519's system refund command (GAP-MOD06-23).
  billingBadgeRefunds(createWorkerSystemRefunds(database), database);
