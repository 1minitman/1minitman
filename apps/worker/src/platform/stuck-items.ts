import type { WholeSetting } from '../config/settings';
import type { FailureNotifier } from './failure-notifier';
import { errorLabel, type Logger } from './logger';

// P-1086 (TRX-862; P-1082 survey #12): a job that completes while one of its items keeps failing
// raised nothing; the item was retried silently for ever. Each such job keeps retrying the item as
// before and, once the item meets the job's stuck rule, raises `job.failed` with the item's id as
// the id: one notification per item (the dedupe key `job.failed:<job>:<item id>`), however many
// runs find it again. Ids only: never a name, an address or a reason text.

/**
 * `jobs.stuck_item_hours` (migration 0320; coordinator ruling, 26 Dec 2026): how long an item may
 * stay due before its job alerts (`face_template.delete`, `liveness.purge`, `badge.refund`,
 * `ip_rules.sync`).
 */
export const STUCK_ITEM_HOURS: WholeSetting = {
  key: 'jobs.stuck_item_hours',
  fallback: 24,
  min: 1,
  max: 720,
};

/**
 * Raises `job.failed` (reason `item_stuck`) for each id. A notification that cannot be written is
 * logged by job and id and does not fail the run: the items are retried and found again next run.
 */
export const raiseStuckItems = async (
  notifier: FailureNotifier,
  job: string,
  ids: readonly string[],
  logger?: Logger,
): Promise<{ items: number; notified: number }> => {
  let notified = 0;
  for (const id of new Set(ids)) {
    try {
      notified += (await notifier.jobFailed({ job, jobId: id, reason: 'item_stuck' })).notified;
    } catch (error) {
      logger?.error('stuck item notification not written', { job, id, error: errorLabel(error) });
    }
  }
  if (ids.length > 0) logger?.warn('stuck items', { job, items: ids.length, notified });
  return { items: new Set(ids).size, notified };
};
