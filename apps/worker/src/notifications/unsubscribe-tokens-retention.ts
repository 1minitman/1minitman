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
