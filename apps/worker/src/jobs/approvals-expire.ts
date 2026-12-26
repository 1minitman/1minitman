import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { translate, type MessageKey } from '@1minitman/i18n';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { adminEventsFromProcess, type AdminEvents } from '../realtime/admin-events';

/** Requests closed per transaction: each batch is one short transaction (TRX-119 (6)). */
export const EXPIRE_BATCH_SIZE = 200;

/** The bell type and the audit action of an expiry (TRX-116 (3), TRX-119 (6)). */
export const APPROVAL_DECIDED_TYPE = 'approval.decided';
export const APPROVAL_EXPIRE_ACTION = 'approval.expire';
/** The engine's audit target for a request (`approval.reject`, `approval.cancel`). */
export const APPROVAL_TARGET = 'admin_approval';

const TITLE_MAX = 120;

const label = (key: string, fallback: string): string => {
  const text = translate('en', key as MessageKey) as string | undefined;
  return text ?? fallback;
};

/**
 * "Request expired: Grant a role": the decided-request title of TRX-116 (3) for `expired`, as the
 * API's approval announcer renders it, in English (admins have no locale yet), at most 120
 * characters. An action with no label reads as its key.
 */
export const expiredTitle = (action: string): string => {
  const title = label('admin.approvals.notification.decided', '')
    .replace('{status}', label('admin.approvals.status.expired', 'expired'))
    .replace('{action}', label(`admin.approvals.action.${action}`, action));
  return [...title].slice(0, TITLE_MAX).join('');
};

export interface ExpireOutcome {
  expired: number;
  batches: number;
}

interface ExpiredRow {
  id: string;
  action: string;
  requested_by: string;
}

/**
 * Closes every `pending` request whose `expires_at` has passed (TRX-119 (6)), in batches of
 * `batchSize`, each in its own transaction:
 *
 * - the request becomes `expired`; `decided_by` and `decided_at` stay empty, as no one decided
  (the table's CHECK allows a decider only on approved, rejected, executed and failed);
 * - one audit row `approval.expire`, actor `system`, target `admin_approval` and the request id,
 *   `{status: pending}` before and `{status: expired}` after: the row the API's audit writer
 *   makes for `approval.cancel`, with no admin and no permission. The worker cannot import that
 *   writer, and both fields here are plain, so nothing is masked either way;
 * - the requester's bell row `approval.decided` with the decided-request title, link
 *   `/access/approvals/<id>` and `dedupe_key` `approval:<id>:expired`. No one else: no admin
 *   decided.
 *
 * Once a batch has committed, each request's requester gets the stream event `approval.decided`
 * with status `expired`, the one a human decision sends (TRX-116), so open consoles update at once
 * instead of on their 30-second poll (GAP-MOD01-30). Once per request, as only the run that
 * closed it publishes. A failed publish is logged with the request's id and changes nothing else:
 * the bell row stands and the poll still catches up.
 *
 * Rows are claimed with `FOR UPDATE SKIP LOCKED`, in a materialized CTE so the rows locked are the
 * rows closed, and re-checked by the UPDATE, so a request an admin is deciding at that moment is
 * left to them, and a second run changes nothing. A run ends on its first empty batch: a short
 * batch can mean only that rows were locked at that moment. The API
 * already refuses a decision once `expires_at` has passed; this makes the stored status agree.
 * Executors' `onClosed` hooks are not called: they take rejections and cancellations only, and
 * the device registration closes its lapsed rows itself (`closeLapsed`).
 */
export const expireApprovals = async (
  database: Database,
  {
    batchSize = EXPIRE_BATCH_SIZE,
    signal,
    onlyIds,
    events,
    logger,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    /** The admin stream; null or absent sends no event (no `REDIS_URL`). */
    events?: AdminEvents | null;
    logger?: Logger;
    /**
     * Tests only: consider these requests and no others. The API and worker suites share one
     * database in CI, and an API test keeps a request past its expiry on purpose (rule 36).
     */
    onlyIds?: readonly string[];
  } = {},
): Promise<ExpireOutcome> => {
  const scope = onlyIds ? [...onlyIds] : null;
  let expired = 0;
  let batches = 0;
  for (;;) {
    if (signal?.aborted) break;
    const rows = await database.sql.begin(async (tx) => {
      // The claim is a MATERIALIZED CTE: it runs once, so the rows it locks are exactly the rows
      // the UPDATE closes. As a subquery in FROM, a plan could run it again (a nested loop
      // rescans its inner side), locking rows the UPDATE never closes: held, so the other run
      // skipped them, and then left pending (P-0367).
      const closed = await tx<ExpiredRow[]>`
        WITH due AS MATERIALIZED (
          SELECT id FROM admin_approvals
           WHERE status = 'pending' AND expires_at <= now()
             AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
           ORDER BY expires_at, id
           LIMIT ${batchSize}
           FOR UPDATE SKIP LOCKED)
        UPDATE admin_approvals a
           SET status = 'expired'
          FROM due
         WHERE a.id = due.id AND a.status = 'pending'
        RETURNING a.id, a.action, a.requested_by`;
      if (closed.length === 0) return closed;
      const ids = closed.map((row) => row.id);
      await tx`
        INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, approval_id,
                                     before, after)
        SELECT 'system', ${APPROVAL_EXPIRE_ACTION}, ${APPROVAL_TARGET}, id::text, id,
               '{"status":"pending"}'::jsonb, '{"status":"expired"}'::jsonb
          FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS t(id, n)
         ORDER BY n`;
      const admins = closed.map((row) => row.requested_by);
      const titles = closed.map((row) => expiredTitle(row.action));
      const links = ids.map(ADMIN_NOTICE_LINKS.approval);
      const keys = ids.map((id) => `approval:${id}:expired`);
      await tx`
        INSERT INTO admin_notifications (admin_id, type, title, link, dedupe_key)
        SELECT admin_id, ${APPROVAL_DECIDED_TYPE}, title, link, dedupe_key
          FROM unnest(${admins}::uuid[], ${titles}::text[], ${links}::text[], ${keys}::text[])
               AS t(admin_id, title, link, dedupe_key)
        ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`;
      // P-0681 (MOD-09 rules 20 and 25): a case or an appeal waiting for an expired ban or unban
      // stops waiting; it stays claimed (or in review) for its admin to decide again.
      await tx`
        WITH waiting AS (
          SELECT id, pending_approval_id AS approval_id FROM moderation_cases
           WHERE pending_approval_id = ANY(${ids}::uuid[])
             FOR UPDATE),
        cleared AS (
          UPDATE moderation_cases c SET pending_approval_id = NULL
            FROM waiting w
           WHERE c.id = w.id
          RETURNING c.id, w.approval_id)
        INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, approval_id,
                                     before, after)
        SELECT 'system', 'case.approval_closed', 'moderation_case', id::text, approval_id,
               jsonb_build_object('pending_approval_id', approval_id),
               '{"pending_approval_id":null,"approval_status":"expired"}'::jsonb
          FROM cleared ORDER BY id`;
      return closed;
    });
    if (rows.length === 0) break;
    if (events) {
      // After the commit: an event never announces an expiry that was rolled back.
      const sent = await Promise.allSettled(
        rows.map((row) => events.approvalDecided(row.requested_by, row.id, 'expired')),
      );
      sent.forEach((result, index) => {
        if (result.status === 'rejected') {
          logger?.warn('approval event not sent', {
            approval_id: rows[index]!.id,
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      });
    }
    expired += rows.length;
    batches += 1;
    // Only an empty batch ends the run. A short one means only that some due rows were locked
    // when it ran (another run's batch, or a decision in progress), and they may be free now: a
    // decision that rolls back leaves its request pending (P-0367).
  }
  return { expired, batches };
};

/**
 * `approvals.expire` ([ADM A06], rule 36, TRX-119 (6)): every 15 minutes, `pending` requests past
 * `expires_at` become `expired`, each with its audit row, the requester's bell row and stream
 * event. Schedule: `worker_jobs.cron` (migration 0013). The Redis connection is opened when a run
 * starts and closed when it ends, so a worker without `REDIS_URL` still starts.
 */
export const createApprovalsExpire = (deps: { events: () => AdminEvents | null }) =>
  defineJob({
    name: 'approvals.expire',
    async handle(_payload, { database, logger, signal }) {
      const events = deps.events();
      try {
        const outcome = await expireApprovals(database, { signal, events, logger });
        logger.info('approvals expired', { expired: outcome.expired, batches: outcome.batches });
      } finally {
        events?.close();
      }
    },
  });

export const approvalsExpire = createApprovalsExpire({ events: adminEventsFromProcess });
