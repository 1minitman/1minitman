import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import { queueSiteRun } from '../site/queue';

// `content.schedule` (MOD-15-WRK-01a, P-0853, TRX-627; [WEB §6.7]): every minute (cron from
// migration 0250), `content_run_schedule()` (baseline) publishes the scheduled CMS items that are
// due and archives the published ones whose `unpublish_at` has passed, each through the workflow
// guard; one refused item (a missing native review, say) is counted and never blocks the rest.
// When anything went live or offline, one site-wide `site.publish` run is queued in the same
// transaction (trigger `schedule`), unless a run is already queued. Counts only in the log.

export const CONTENT_SCHEDULE_JOB = 'content.schedule';

interface ScheduleRow {
  o_entity_type: string;
  o_published: number;
  o_archived: number;
  o_failed: number;
}

export const contentSchedule = defineJob({
  name: CONTENT_SCHEDULE_JOB,
  async handle(_payload, { database, logger }) {
    const result = await withWorkerTx(database, async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT * FROM content_run_schedule()`,
      )) as unknown as ScheduleRow[];
      const total = (key: 'o_published' | 'o_archived' | 'o_failed') =>
        rows.reduce((sum, row) => sum + Number(row[key]), 0);
      const published = total('o_published');
      const archived = total('o_archived');
      const queued = published + archived > 0 ? await queueSiteRun(tx, 'schedule') : false;
      return { published, archived, failed: total('o_failed'), queued };
    });
    if (result.failed > 0) logger.warn('scheduled content not changed', { failed: result.failed });
    logger.info('content schedule ran', result);
  },
});
