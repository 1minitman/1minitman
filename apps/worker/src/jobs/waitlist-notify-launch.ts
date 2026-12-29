import { WAITLIST_NOTIFY_LAUNCH_JOB, type AppLocale } from '@1minitman/contracts';
import {
  enqueueNotification,
  WAITLIST_IDENTIFIER_COLUMN,
  withWorkerTx,
  type Database,
} from '@1minitman/db';
import type { FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { fieldCipherFromProcess } from '../waitlist/cipher';

// `waitlist.notify_launch` (MOD-15-API-08b, P-0645; TRX-428; MOD-15 plan §4.2 "Queue W02 for a
// city", TR §11 "one W02 per confirmed entry of the city"). Filed only by the executor of an
// approved `waitlist.launch_notify` (TRX-181's run parameters). Before anything is sent the
// approval is checked again (coordinator): it must be executed, for this action and this city,
// and the city must still be live. A missing, pending, rejected or mismatched approval, or a city
// taken off live, sends nothing and is logged as an error, so a forged run request cannot start a
// mass e-mail. The approval is not single-use: a second run request naming the same executed
// approval reaches only entries confirmed since the first run (the right message for them); only
// the approval executor and the database owner file these requests. Then, in batches, each confirmed
// entry of the city is opened, sealed again for the outbox, sent W02 once (dedupe per entry) and
// marked `notified`. A rerun finds no confirmed entry left and sends nothing more. W02 carries no
// unsubscribe yet (GAP-MOD15-24).

export const LAUNCH_TEMPLATE = 'W02';
export const LAUNCH_BATCH = 200;
export const LAUNCH_ACTION = 'waitlist.launch_notify';
const RECIPIENT_COLUMN = 'notifications.recipient_enc';

const payload = z.object({
  city_id: z.number().int().positive(),
  approval_id: z.uuid(),
  requested_by: z.string().optional(),
});
export type LaunchRun = z.infer<typeof payload>;

/** Why the run may not send, or null when its approval holds for this city. */
export const launchRefusal = async (database: Database, run: LaunchRun): Promise<string | null> => {
  const [approval] = [
    ...(await database.db.execute<{ status: string; action: string; target_id: string | null }>(sql`
      SELECT status::text AS status, action, target_id FROM admin_approvals
       WHERE id = ${run.approval_id}::uuid`)),
  ];
  if (!approval) return 'no such approval';
  if (approval.action !== LAUNCH_ACTION) return 'the approval is for another action';
  if (approval.target_id !== String(run.city_id)) return 'the approval is for another city';
  if (approval.status !== 'executed') return `the approval is ${approval.status}`;
  const [city] = [
    ...(await database.db.execute<{ market_status: string | null }>(sql`
      SELECT market_status FROM cities WHERE id = ${run.city_id}`)),
  ];
  if (city?.market_status !== 'live') return 'the city is not live';
  return null;
};

type Entry = {
  id: string;
  identifier_enc: Uint8Array;
  identifier_hash: Uint8Array;
  locale: AppLocale;
  city: string;
};

/** One batch in one transaction; the number of entries sent W02. */
export const sendLaunchBatch = async (
  database: Database,
  cipher: FieldCipher,
  cityId: number,
  batch = LAUNCH_BATCH,
): Promise<number> =>
  withWorkerTx(database, async (tx) => {
    const entries = (await tx.execute(sql`
      SELECT e.id::text AS id, e.identifier_enc, e.identifier_hash, e.locale::text AS locale,
             c.name AS city
        FROM waitlist_entries e JOIN cities c ON c.id = e.city_id
       WHERE e.city_id = ${cityId} AND e.status = 'confirmed' AND e.identifier_enc IS NOT NULL
         -- P-1178 (TRX-952): an entry that left the list gets no W02.
         AND e.unsubscribed_at IS NULL
       ORDER BY e.id LIMIT ${batch}
         FOR UPDATE OF e SKIP LOCKED`)) as unknown as Entry[];
    for (const entry of entries) {
      const address = await cipher.decrypt(
        WAITLIST_IDENTIFIER_COLUMN,
        entry.id,
        entry.identifier_enc,
      );
      await enqueueNotification(tx, {
        templateCode: LAUNCH_TEMPLATE,
        recipient: {
          kind: 'waitlist',
          channel: 'email',
          addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, entry.id, address),
          addressHash: new Uint8Array(entry.identifier_hash),
          sourceId: entry.id,
        },
        locale: entry.locale,
        params: { city: entry.city },
        dedupeKey: `waitlist_launch:${entry.id}`,
      });
      // The re-check: only a row still confirmed is moved (it is locked, so it is).
      await tx.execute(sql`
        UPDATE waitlist_entries SET status = 'notified', notified_at = now()
         WHERE id = ${entry.id}::uuid AND status = 'confirmed'`);
    }
    return entries.length;
  });

export interface NotifyLaunchDeps {
  cipher: () => FieldCipher | null;
  batch?: number;
}

/** Runs one approved launch: the refusal checked first, then every batch. */
export const runLaunch = async (
  database: Database,
  logger: Pick<Logger, 'error' | 'info'>,
  deps: NotifyLaunchDeps,
  run: LaunchRun,
): Promise<{ sent: number; refused: string | null }> => {
  const refused = await launchRefusal(database, run);
  if (refused) {
    logger.error('waitlist launch message refused', {
      approval_id: run.approval_id,
      city_id: run.city_id,
      reason: refused,
    });
    return { sent: 0, refused };
  }
  const cipher = deps.cipher();
  // Fails the run (retried by the queue) rather than sending without a sealed address.
  if (!cipher) throw new Error('waitlist launch message: the field key is not configured');
  let sent = 0;
  for (;;) {
    const done = await sendLaunchBatch(database, cipher, run.city_id, deps.batch ?? LAUNCH_BATCH);
    sent += done;
    if (done === 0) break;
  }
  logger.info('waitlist launch message queued', { city_id: run.city_id, sent });
  return { sent, refused: null };
};

export const createWaitlistNotifyLaunch = (deps: NotifyLaunchDeps) =>
  defineJob({
    name: WAITLIST_NOTIFY_LAUNCH_JOB,
    payload,
    async handle(run, { database, logger }) {
      await runLaunch(database, logger, deps, run);
    },
  });

export const waitlistNotifyLaunch = createWaitlistNotifyLaunch({ cipher: fieldCipherFromProcess });
