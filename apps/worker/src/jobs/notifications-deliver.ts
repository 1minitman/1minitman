import { withWorkerTx } from '@1minitman/db';
import { deliverNext, type DeliveryDeps, type Outcome } from '../notifications/deliver';
import { defineJob } from '../platform/job';

/** How long one run keeps polling for new rows; the next run starts on the minute (migration 0024). */
export const RUN_MS = 50_000;
/** The pause between polls when nothing is due. */
export const POLL_MS = 2_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export interface DeliverJobDeps {
  settings: () => DeliveryDeps;
  runMs?: number;
  pollMs?: number;
  now?: () => number;
}

/**
 * `notifications.deliver` v1 (MOD-11-WRK-01a, TRX-149): e-mail only. Every minute (migration 0024);
 * each run takes due e-mail rows one by one until none is left, then polls every 2 s for about
 * 50 s, so a one-time code leaves within seconds. A row left waiting (no copy, no link base, no
 * field key, no vendor key) is skipped for the rest of the run and tried again by the next one;
 * the run logs, once, how many waited and why, by template code. Only counts, reasons and
 * template codes are logged (rule 23).
 */
export const createNotificationsDeliver = (deps: DeliverJobDeps) =>
  defineJob({
    name: 'notifications.deliver',
    expireInSeconds: 120,
    async handle(_payload, { database, logger, signal }) {
      const settings = deps.settings();
      const now = deps.now ?? Date.now;
      const end = now() + (deps.runMs ?? RUN_MS);
      const skip: string[] = [];
      const counts: Record<Outcome['kind'], number> = {
        sent: 0,
        suppressed: 0,
        failed: 0,
        waiting: 0,
      };
      const waiting = new Map<string, Set<string>>();
      while (!signal?.aborted && now() < end) {
        const delivered = await withWorkerTx(database, (tx) => deliverNext(tx, settings, skip));
        if (!delivered) {
          await sleep(deps.pollMs ?? POLL_MS, signal);
          continue;
        }
        counts[delivered.outcome.kind] += 1;
        if (delivered.outcome.kind === 'waiting') {
          skip.push(delivered.id);
          const codes = waiting.get(delivered.outcome.reason) ?? new Set<string>();
          waiting.set(delivered.outcome.reason, codes.add(delivered.templateCode));
        }
        if (delivered.outcome.kind === 'failed') {
          logger.warn('notification e-mail failed', {
            notification_id: delivered.id,
            template: delivered.templateCode,
            error: delivered.outcome.error,
          });
        }
      }
      for (const [reason, codes] of waiting) {
        logger.warn('notification e-mails left queued', { reason, templates: [...codes].sort() });
      }
      if (counts.sent + counts.suppressed + counts.failed + counts.waiting > 0) {
        logger.info('notification e-mails delivered', counts);
      }
    },
  });
