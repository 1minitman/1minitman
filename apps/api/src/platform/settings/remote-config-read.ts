import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

/**
 * The live settings' read (P-1003): one query for every registered key, straight from
 * `remote_config` on the API's own database (the member API's login holds `SELECT (key, value)`).
 * It does not go through the platform config's Redis cache, so no setting read here depends on a
 * live setting (the cache's own Redis timeout is one).
 */
export const remoteConfigRead =
  (database: Database) =>
  async (keys: readonly string[]): Promise<ReadonlyMap<string, unknown>> => {
    const rows = (await database.db.execute(sql`
      SELECT key, value FROM remote_config
       WHERE key IN (${sql.join(
         keys.map((key) => sql`${key}`),
         sql`, `,
       )})`)) as unknown as { key: string; value: unknown }[];
    return new Map(rows.map((row) => [row.key, row.value]));
  };
