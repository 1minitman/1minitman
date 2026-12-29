import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The member API's only way into web_redirects_daily: record_redirect_counts() (0248), a definer
// that checks every row again and adds the hits per day and dimension. P-1038 (TRX-814, L4;
// migration 0304): before it, claim_redirect_batch() keeps the batch's hash for the signature
// window; a hash already kept means the batch was counted, and nothing is added again. Both run in
// one transaction, so a batch the definer refuses keeps no hash and a corrected one still lands.

export interface RedirectCount {
  day: string;
  event: 'store_redirect' | 'qr_scan';
  store: 'app_store' | 'google_play' | 'download' | 'waitlist';
  src: string;
  placement: string;
  campaign: string;
  country: string;
  hits: number;
}

export interface RedirectCountStore {
  /**
   * The rows written; 'invalid' when the definer refuses the batch (a day out of range);
   * 'duplicate' when a batch with the same signed-material hash was already counted.
   */
  record(
    rows: readonly RedirectCount[],
    batch: { batchHash: string },
  ): Promise<number | 'invalid' | 'duplicate'>;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

export const postgresRedirectCountStore = (database: Database): RedirectCountStore => ({
  async record(rows, { batchHash }) {
    if (!HEX_SHA256.test(batchHash)) throw new Error('batchHash must be a SHA-256 in hex');
    // Only the eight keys reach the database, whatever the caller's objects carry.
    const batch = rows.map(({ day, event, store, src, placement, campaign, country, hits }) => ({
      day,
      event,
      store,
      src,
      placement,
      campaign,
      country,
      hits,
    }));
    try {
      return await database.db.transaction(async (tx) => {
        const [claim] = (await tx.execute(sql`
          SELECT claim_redirect_batch(decode(${batchHash}, 'hex')::sha256_hash) AS fresh
        `)) as unknown as { fresh: boolean }[];
        if (!claim?.fresh) return 'duplicate' as const;
        const [row] = (await tx.execute(sql`
          SELECT record_redirect_counts(${JSON.stringify(batch)}::text::jsonb) AS n
        `)) as unknown as { n: number }[];
        return Number(row!.n);
      });
    } catch (error) {
      const code =
        (error as { code?: string; cause?: { code?: string } }).code ??
        (error as { cause?: { code?: string } }).cause?.code;
      if (code === '22023') return 'invalid';
      throw error;
    }
  },
});
