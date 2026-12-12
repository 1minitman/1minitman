import { expireDmRequest, EXPIRED_CLOSE_REASON, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  memberEventsFromEnv,
  type MemberEvents,
  type MemberFrame,
} from '../realtime/member-events';

/** Requests handled per transaction. */
export const DM_EXPIRE_BATCH_SIZE = 200;

export interface DmExpireOptions {
  logger: Logger;
  now?: Date;
  events?: MemberEvents | null;
  /** Tests only: touch these requests alone (the database is shared in CI). */
  onlyIds?: readonly string[];
}

/**
 * `dm.expire` (plan §6; TRX-242): every unanswered request (`pending` or `filtered`, coordinator)
 * past `expires_at` becomes `expired` and its conversation is closed `expired` (GAP-MOD08-20), a
 * batch per transaction. After commit the sender gets `request.updated` and both members
 * `conversation.closed`; a failed publish is logged and never fails the run.
 */
export const expireDmRequests = async (
  database: Database,
  options: DmExpireOptions,
): Promise<{ expired: number }> => {
  const at = (options.now ?? new Date()).toISOString();
  const scope = options.onlyIds
    ? sql`AND id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])`
    : sql``;
  const frames: MemberFrame[] = [];
  let expired = 0;
  for (;;) {
    const batch = await withWorkerTx(database, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM dm_requests
         WHERE status IN ('pending', 'filtered') AND expires_at <= ${at}::timestamptz ${scope}
         ORDER BY expires_at, id LIMIT ${DM_EXPIRE_BATCH_SIZE} FOR UPDATE SKIP LOCKED`);
      for (const row of rows) {
        const e = await expireDmRequest(tx, row.id);
        if (!e) continue;
        expired += 1;
        frames.push({
          userId: e.senderId,
          type: 'request.updated',
          data: { request_id: e.requestId, status: 'expired' },
        });
        if (e.conversationClosed) {
          for (const userId of [e.senderId, e.recipientId]) {
            frames.push({
              userId,
              type: 'conversation.closed',
              data: { conversation_id: e.conversationId, reason: EXPIRED_CLOSE_REASON },
            });
          }
        }
      }
      return rows.length;
    });
    if (batch < DM_EXPIRE_BATCH_SIZE) break;
  }
  if (options.events && frames.length > 0) {
    const failed = await options.events.publish(frames);
    if (failed > 0) options.logger.warn('request frames not published', { failed });
  }
  return { expired };
};

/** `dm.expire`: hourly (`worker_jobs.cron`, migration 0072). */
export const createDmExpire = (deps: {
  events: () => MemberEvents | null;
  /** Tests only: run options such as `onlyIds` (the database is shared in CI). */
  run?: Pick<DmExpireOptions, 'onlyIds' | 'now'>;
}) =>
  defineJob({
    name: 'dm.expire',
    async handle(_payload, { database, logger }) {
      const events = deps.events();
      try {
        const outcome = await expireDmRequests(database, { ...deps.run, logger, events });
        logger.info('dm request expiry run', { ...outcome });
      } finally {
        events?.close();
      }
    },
  });

export const dmExpire = createDmExpire({ events: () => memberEventsFromEnv(process.env) });
