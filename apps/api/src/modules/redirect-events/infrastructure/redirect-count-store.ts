import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The member API's only way into web_redirects_daily: record_redirect_counts() (0248), a definer
// that checks every row again and adds the hits per day and dimension.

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
  /** The rows written, or 'invalid' when the definer refuses the batch (a day out of range). */
  record(rows: readonly RedirectCount[]): Promise<number | 'invalid'>;
}

export const postgresRedirectCountStore = (database: Database): RedirectCountStore => ({
  async record(rows) {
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
      const [row] = (await database.db.execute(sql`
        SELECT record_redirect_counts(${JSON.stringify(batch)}::text::jsonb) AS n
      `)) as unknown as { n: number }[];
      return Number(row!.n);
    } catch (error) {
      const code =
        (error as { code?: string; cause?: { code?: string } }).code ??
        (error as { cause?: { code?: string } }).cause?.code;
      if (code === '22023') return 'invalid';
      throw error;
    }
  },
});
