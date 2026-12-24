import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// MOD-15-WRK-01a (P-0853, TRX-627): `content.schedule` and `site.rebuild` queue a site-wide run
// (`entity_type = 'site'`). One is queued at a time (migration 0250's unique index), and none is
// added while any run is queued: every build is of the whole site, so a queued run covers it.

export type SiteRunTrigger = 'schedule' | 'rebuild';

/** Queues one site-wide run unless a run is already queued; whether one was added. */
export const queueSiteRun = async (tx: Tx, trigger: SiteRunTrigger): Promise<boolean> => {
  const rows = (await tx.execute(sql`
    INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
    SELECT 'site', 'site', 1, 'queued', ${trigger}
     WHERE NOT EXISTS (SELECT 1 FROM cms_publish_runs WHERE status = 'queued')
    ON CONFLICT (entity_id) WHERE status = 'queued' AND entity_type = 'site' DO NOTHING
    RETURNING id`)) as unknown as unknown[];
  return rows.length > 0;
};
