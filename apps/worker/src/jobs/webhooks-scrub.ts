import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { readWholeSetting, type WholeSetting } from '../config/settings';
import { defineJob } from '../platform/job';

// `webhooks.scrub` (P-1037, TRX-813; migration 0305): an inbound webhook's body is kept only while
// it may be needed. Daily, every row done with (processed, failed or ignored) and older than
// `webhooks.retention_days` has its payload emptied, and so has every unverified row whatever its
// age; the row stays (dedupe, the webhook health board, the counts). A row still `received` is
// never touched. A failed row past the window can no longer be replayed from A19.

/** `webhooks.retention_days`: seeded 180 (the dispute lookback); the final period is an owner item. */
export const RETENTION_SETTING: WholeSetting = {
  key: 'webhooks.retention_days',
  fallback: 180,
  min: 30,
  max: 3650,
};

/** Rows emptied per statement: short transactions, so the intake's writes never wait long. */
export const SCRUB_BATCH = 500;

/** Empties every due row, batch by batch, until none is left or the worker stops; the count. */
export const scrubWebhookEvents = async (
  database: Pick<Database, 'db'>,
  signal?: AbortSignal,
): Promise<{ scrubbed: number; days: number }> => {
  const days = await readWholeSetting(database, RETENTION_SETTING);
  let scrubbed = 0;
  for (;;) {
    if (signal?.aborted) break;
    const [row] = (await database.db.execute(
      sql`SELECT scrub_webhook_events(${days}::int, ${SCRUB_BATCH}::int) AS n`,
    )) as unknown as { n: number }[];
    const n = Number(row?.n ?? 0);
    scrubbed += n;
    if (n < SCRUB_BATCH) break;
  }
  return { scrubbed, days };
};

export const webhooksScrub = defineJob({
  name: 'webhooks.scrub',
  expireInSeconds: 600,
  async handle(_payload, { database, logger, signal }) {
    const outcome = await scrubWebhookEvents(database, signal);
    logger.info('webhooks.scrub finished', { ...outcome });
  },
});
