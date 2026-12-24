import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

/*
 * `careers.close` (MOD-15-WRK-02b, P-0858; TRX-632; [WEB W24, W30]; coordinator rulings of 23 Dec
 * 2026). Hourly (cron from migration 0259):
 *
 * 1. A live job (published, or a draft still live at its snapshot, B2) whose `closes_at` has passed
 *    is archived as the system through the workflow guard (the JobPosting goes with its page), and
 *    an `unpublish` publish run is queued so `site.publish` purges `/careers/{slug}` and the
 *    listing. A job the guard refuses is counted and logged; the others go on.
 * 2. Every application of a job that has closed (archived, or past `closes_at`) and has no
 *    `retention_until` is given one: the close (`archived_at`, else `closes_at`) plus
 *    `careers.application_retention_months` (12), or `careers.future_roles_retention_months` (24,
 *    a proposed value: GAP-MOD15-29) for an applicant who consented to future roles. A key not set
 *    or not a whole number of at least 1 falls back to those defaults. `applications.purge` then
 *    deletes what is due. Counts only in the log.
 */

export const CAREERS_CLOSE_JOB = 'careers.close';
export const APPLICATION_RETENTION_MONTHS_DEFAULT = 12;
export const FUTURE_ROLES_RETENTION_MONTHS_DEFAULT = 24;

export interface CareersCloseOptions {
  /** Tests only: consider these jobs and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

export const closeCareers = async (
  database: Database,
  options: CareersCloseOptions = {},
): Promise<{ closed: number; refused: number; stamped: number }> => {
  const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
  const due = (await database.db.execute(sql`
    SELECT j.id::text AS id FROM careers_jobs j
     WHERE (j.status = 'published' OR j.live_revision_id IS NOT NULL) AND j.status <> 'archived'
       AND j.closes_at <= now()
       AND (${scope}::uuid[] IS NULL OR j.id = ANY (${scope}::uuid[]))
     ORDER BY j.closes_at, j.id`)) as unknown as { id: string }[];
  let closed = 0;
  let refused = 0;
  for (const { id } of due) {
    try {
      const archived = await withWorkerTx(database, async (tx) => {
        const rows = (await tx.execute(sql`
          UPDATE careers_jobs SET status = 'archived'
           WHERE id = ${id}::uuid AND status <> 'archived' AND closes_at <= now()
          RETURNING version`)) as unknown as { version: number }[];
        if (rows.length === 0) return false;
        await tx.execute(sql`
          INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
          VALUES ('careers_jobs', ${id}, ${Math.max(1, Number(rows[0]!.version))}, 'queued', 'unpublish')`);
        return true;
      });
      if (archived) closed += 1;
    } catch {
      refused += 1;
    }
  }
  const stamped = (await database.db.execute(sql`
    WITH months AS (
      SELECT config_int('careers.application_retention_months', ${APPLICATION_RETENTION_MONTHS_DEFAULT}) AS regular,
             config_int('careers.future_roles_retention_months', ${FUTURE_ROLES_RETENTION_MONTHS_DEFAULT}) AS future)
    UPDATE job_applications a
       SET retention_until = coalesce(j.archived_at, j.closes_at) + make_interval(months =>
             CASE WHEN a.consent_future_roles
                  THEN CASE WHEN m.future >= 1 THEN m.future ELSE ${FUTURE_ROLES_RETENTION_MONTHS_DEFAULT}::int END
                  ELSE CASE WHEN m.regular >= 1 THEN m.regular ELSE ${APPLICATION_RETENTION_MONTHS_DEFAULT}::int END
             END)
      FROM careers_jobs j, months m
     WHERE a.job_id = j.id AND a.retention_until IS NULL
       AND (j.status = 'archived' OR j.closes_at <= now())
       AND coalesce(j.archived_at, j.closes_at) IS NOT NULL
       AND (${scope}::uuid[] IS NULL OR j.id = ANY (${scope}::uuid[]))
    RETURNING a.id`)) as unknown as unknown[];
  return { closed, refused, stamped: stamped.length };
};

export const createCareersClose = (options: CareersCloseOptions = {}) =>
  defineJob({
    name: CAREERS_CLOSE_JOB,
    async handle(_payload, { database, logger }) {
      const outcome = await closeCareers(database, options);
      if (outcome.refused > 0) logger.warn('careers.close could not archive some jobs', outcome);
      else if (outcome.closed + outcome.stamped > 0) logger.info('closed jobs archived', outcome);
    },
  });

export const careersClose = createCareersClose();
