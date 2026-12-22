import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import { queueSiteRun } from '../site/queue';

// `site.rebuild` (MOD-15-WRK-01a, P-0853, TRX-627; [WEB §6.7]; GAP-MOD15-14): "daily and at
// section windows". Every five minutes (cron from migration 0250) it queues one site-wide
// `site.publish` run (trigger `rebuild`) when a section of a published page has opened or closed
// (`visible_from` or `visible_until` passed) since the last build that succeeded, or when no build
// has succeeded for a day. Nothing is added while a run is queued. A stat's age has no source yet
// (carried in GAP-MOD15-14). With no build ever, the window looked at is the last day.

export const SITE_REBUILD_JOB = 'site.rebuild';
/** A rebuild at least this often, whatever changed ("daily"). */
export const REBUILD_EVERY_HOURS = 24;

export interface SiteRebuildOptions {
  /** Tests only: a shorter "daily". */
  everyHours?: number;
}

export const createSiteRebuild = (options: SiteRebuildOptions = {}) =>
  defineJob({
    name: SITE_REBUILD_JOB,
    async handle(_payload, { database, logger }) {
      const result = await withWorkerTx(database, async (tx) => {
        const [due] = (await tx.execute(sql`
        WITH last AS (
          SELECT max(finished_at) AS at FROM cms_publish_runs WHERE status = 'succeeded')
        SELECT (SELECT at FROM last) IS NULL
                 OR (SELECT at FROM last) < now() - make_interval(hours => ${options.everyHours ?? REBUILD_EVERY_HOURS})
                 AS daily,
               EXISTS (
                 SELECT 1 FROM site_page_sections s JOIN site_pages p ON p.id = s.page_id
                  WHERE p.status = 'published'
                    AND ((s.visible_from > coalesce((SELECT at FROM last), now() - interval '1 day')
                          AND s.visible_from <= now())
                      OR (s.visible_until > coalesce((SELECT at FROM last), now() - interval '1 day')
                          AND s.visible_until <= now()))) AS opened`)) as unknown as {
          daily: boolean;
          opened: boolean;
        }[];
        const reason = due?.opened ? 'window' : due?.daily ? 'daily' : null;
        const queued = reason ? await queueSiteRun(tx, 'rebuild') : false;
        return { reason, queued };
      });
      logger.info('site rebuild checked', result);
    },
  });

export const siteRebuild = createSiteRebuild();
