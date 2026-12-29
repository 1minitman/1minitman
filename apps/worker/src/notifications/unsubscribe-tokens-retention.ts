import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { RetentionPart } from '../retention/parts';

// MOD-11's part of `retention.purge` (P-0612; TRX-397; api-coordinator, 17 Dec 2026): member e-mail
// unsubscribe links past `expires_at` (0192, `notifications.unsubscribe_token_days`). One token is
// issued per e-mail, and issuing drops the member's own expired links; this removes the rest, for
// members who stopped getting mail. An expired link already answers 404, so nothing is lost.

/** Rows removed per statement, so one run never holds a long lock. */
export const UNSUBSCRIBE_PURGE_BATCH = 5000;

export const unsubscribeTokensRetentionPart = (): RetentionPart => ({
  name: 'notifications.unsubscribe_tokens',
  owner: 'MOD-11',
  async run({ database, signal }) {
    let deleted = 0;
    for (;;) {
      if (signal?.aborted) break;
      const removed = await withWorkerTx(database, async (tx) => {
        const rows = (await tx.execute(sql`
          DELETE FROM email_unsubscribe_tokens
           WHERE token_hash IN (SELECT token_hash FROM email_unsubscribe_tokens
                                 WHERE expires_at <= now()
                                 LIMIT ${UNSUBSCRIBE_PURGE_BATCH})
          RETURNING 1`)) as unknown as unknown[];
        return rows.length;
      });
      deleted += removed;
      if (removed < UNSUBSCRIBE_PURGE_BATCH) break;
    }
    return { expired_links: deleted };
  },
});

/** A pending rejoin's life: `waitlist.purge`'s unconfirmed-entry life, as `waitlist_confirm` reads it. */
export const WAITLIST_REJOIN_DAYS = 7;

/**
 * MOD-15's part (P-1178; TRX-952; GAP-MOD15-24): waitlist unsubscribe links past `expires_at` (0342,
 * the same `notifications.unsubscribe_token_days`), and pending rejoins older than
 * WAITLIST_REJOIN_DAYS, which `waitlist_confirm` no longer accepts. Issuing drops the entry's own
 * expired links; this removes the rest. Neither changes anything any more, so nothing is lost.
 */
export const waitlistUnsubscribeTokensRetentionPart = (): RetentionPart => ({
  name: 'waitlist.unsubscribe_tokens',
  owner: 'MOD-15',
  async run({ database, signal }) {
    let deleted = 0;
    for (;;) {
      if (signal?.aborted) break;
      const removed = await withWorkerTx(database, async (tx) => {
        const rows = (await tx.execute(sql`
          DELETE FROM waitlist_unsubscribe_tokens
           WHERE token_hash IN (SELECT token_hash FROM waitlist_unsubscribe_tokens
                                 WHERE expires_at <= now()
                                 LIMIT ${UNSUBSCRIBE_PURGE_BATCH})
          RETURNING 1`)) as unknown as unknown[];
        return rows.length;
      });
      deleted += removed;
      if (removed < UNSUBSCRIBE_PURGE_BATCH) break;
    }
    let rejoins = 0;
    for (;;) {
      if (signal?.aborted) break;
      const removed = await withWorkerTx(database, async (tx) => {
        const rows = (await tx.execute(sql`
          DELETE FROM waitlist_rejoins
           WHERE entry_id IN (SELECT entry_id FROM waitlist_rejoins
                               WHERE created_at <= now() - make_interval(days => ${WAITLIST_REJOIN_DAYS})
                               LIMIT ${UNSUBSCRIBE_PURGE_BATCH})
          RETURNING 1`)) as unknown as unknown[];
        return rows.length;
      });
      rejoins += removed;
      if (removed < UNSUBSCRIBE_PURGE_BATCH) break;
    }
    return { expired_links: deleted, expired_rejoins: rejoins };
  },
});
