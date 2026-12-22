import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// MOD-15-WRK-01a (P-0853, TRX-627; coordinator rulings of 22 Dec 2026): what changes the live
// website queues a `site.publish` run in the same transaction, so a refused or rolled-back change
// queues nothing. `cms_publish_runs` is the outbox (migration 0250): the worker picks queued runs
// up within a minute and builds once for all of them. The run carries ids and the version only.

export type PublishTrigger = 'publish' | 'unpublish' | 'settings';

export interface QueuedChange {
  /** The table that changed (`site_pages`, `redirects`, `site_settings` ...). */
  entityType: string;
  /** Its id, or the setting's key. */
  entityId: string;
  /** The row's version after the change; 1 for rows without one (redirects). */
  version: number;
  trigger: PublishTrigger;
  /** The admin who made the change. */
  startedBy: string | null | undefined;
}

/** Inserts one `queued` run for `change` inside `tx`. */
export const queuePublishRun = async (tx: Tx, change: QueuedChange): Promise<void> => {
  await tx.execute(sql`
    INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger, started_by)
    VALUES (${change.entityType}, ${change.entityId}, ${Math.max(1, Math.trunc(change.version))},
            'queued', ${change.trigger}, ${change.startedBy ?? null}::uuid)`);
};
