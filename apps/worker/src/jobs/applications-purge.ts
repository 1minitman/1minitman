import { allowIdleSql, type Database } from '@1minitman/db';
import { defineJob, type RetentionOutput, DEFAULT_JOB_EXPIRY_MS } from '../platform/job';
import {
  openWebUploadStore,
  uuidList,
  type WebUploadObjectStore,
  type WebUploadStorage,
} from '../web-uploads/storage';

/*
 * `applications.purge` (MOD-15-WRK-02b, P-0858; TRX-632; [SQL] `job_applications.retention_until`,
 * DN-15; coordinator rulings of 23 Dec 2026): daily at 02:30 UTC (cron from migration 0259),
 * destructive, never run on demand (baseline catalogue). Deletes job applications whose
 * `retention_until` has passed (`careers.close` sets it when the job closes: 12 months, or 24 for an
 * applicant who consented to future roles, a proposed value: GAP-MOD15-29). As `contact.retention`
 * does: each application is claimed in its own transaction (FOR UPDATE SKIP LOCKED); its CV goes
 * first (each upload's object, then its `web_uploads` row), then the application. A failed object
 * delete rolls the claim back and the next run retries. One audit row per run that deleted
 * something, counts only; the log holds counts only. P-1058 (TRX-834, migration 0314): a legal
 * hold may name an application (`job_application`), and a held one is kept with its CV.
 */

export const APPLICATIONS_PURGE_JOB = 'applications.purge';
export const APPLICATIONS_PURGE_BATCH = 100;

export interface ApplicationsPurgeOutcome {
  applications: number;
  uploads: number;
}

export interface ApplicationsPurgeOptions {
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these applications and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

export const purgeApplications = async (
  database: Database,
  store: WebUploadObjectStore,
  { batchSize = APPLICATIONS_PURGE_BATCH, signal, onlyIds }: ApplicationsPurgeOptions = {},
): Promise<ApplicationsPurgeOutcome> => {
  const outcome: ApplicationsPurgeOutcome = { applications: 0, uploads: 0 };
  const scope = uuidList(onlyIds);
  for (;;) {
    if (signal?.aborted) break;
    const due = await database.sql<{ id: string }[]>`
      SELECT a.id::text AS id FROM job_applications a
       WHERE a.retention_until < now()
         AND NOT has_legal_hold('job_application', a.id)
         AND (${scope}::uuid[] IS NULL OR a.id = ANY (${scope}::uuid[]))
       ORDER BY a.retention_until, a.id
       LIMIT ${batchSize}`;
    if (due.length === 0) break;
    let deleted = 0;
    for (const { id } of due) {
      if (signal?.aborted) break;
      const uploads = await database.sql.begin(async (tx) => {
        // P-1397 (TRX-1172): the worker login's idle limit (120 s) would end a stalled R2 call.
        await allowIdleSql(
          tx,
          DEFAULT_JOB_EXPIRY_MS,
          'R2 deletes inside the transaction, no per-call timeout yet (P-1406 moves them out)',
        );
        const [row] = await tx<{ id: string }[]>`
          SELECT a.id FROM job_applications a
           WHERE a.id = ${id}::uuid AND a.retention_until < now()
             AND NOT has_legal_hold('job_application', a.id)
           FOR UPDATE SKIP LOCKED`;
        if (!row) return null;
        const files = await tx<{ storage_key: string }[]>`
          SELECT u.storage_key FROM web_uploads u
           WHERE (u.attached_to_type = 'job_applications' AND u.attached_to_id = ${id}::uuid)
              OR u.id = (SELECT a.cv_upload_id FROM job_applications a WHERE a.id = ${id}::uuid)
           ORDER BY u.id
           FOR UPDATE`;
        for (const file of files) {
          await store.delete(file.storage_key, signal ? { signal } : {});
        }
        await tx`DELETE FROM job_applications WHERE id = ${id}::uuid`;
        await tx`DELETE FROM web_uploads
                  WHERE storage_key = ANY (${files.map((f) => f.storage_key)}::text[])`;
        return files.length;
      });
      if (uploads === null) continue;
      deleted += 1;
      outcome.applications += 1;
      outcome.uploads += uploads;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (deleted === 0) break;
  }
  if (outcome.applications > 0) {
    await database.sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
      VALUES ('system', ${APPLICATIONS_PURGE_JOB}, 'job_applications', NULL,
              jsonb_build_object('applications', ${outcome.applications}::int,
                                 'uploads', ${outcome.uploads}::int))`;
  }
  return outcome;
};

export interface ApplicationsPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => WebUploadStorage;
  appEnv: string;
  /** Tests only: as `ApplicationsPurgeOptions.onlyIds`. */
  onlyIds?: readonly string[];
}

export const createApplicationsPurge = (deps: ApplicationsPurgeDeps) =>
  defineJob({
    name: APPLICATIONS_PURGE_JOB,
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const store = openWebUploadStore(APPLICATIONS_PURGE_JOB, deps.storage(), deps.appEnv, logger);
      // No storage settings: nothing was purged (P-1336).
      if (!store) return { rows_affected: {} };
      const outcome = await purgeApplications(database, store, {
        ...(signal ? { signal } : {}),
        ...(deps.onlyIds ? { onlyIds: deps.onlyIds } : {}),
      });
      logger.info('job applications past retention deleted', { ...outcome });
      // P-1336 (GAP-MOD16-56): the applications deleted (their CVs go with them).
      return { rows_affected: { applications_contacts: outcome.applications } };
    },
  });
