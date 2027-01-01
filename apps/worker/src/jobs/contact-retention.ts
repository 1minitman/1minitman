import { allowIdleSql, type Database } from '@1minitman/db';
import { defineJob, type RetentionOutput, DEFAULT_JOB_EXPIRY_MS } from '../platform/job';
import {
  openWebUploadStore,
  uuidList,
  type WebUploadObjectStore,
  type WebUploadStorage,
} from '../web-uploads/storage';

// `contact.retention` (MOD-14-WRK-01, P-0567; TRX-352; plan §4.2, [TR §11], DN-24; coordinator,
// 15 Dec 2026): daily, destructive, never run on demand (baseline catalogue). Deletes website
// contact submissions and safety reports past `retention_until`, except those under a legal hold
// (`has_legal_hold('contact_submission', id)`, a hold waiting for approval included). Each
// submission is claimed in its own transaction (FOR UPDATE SKIP LOCKED); its uploads go first
// (each quarantine object, then the `web_uploads` rows), then the submission. A failed object
// delete rolls the claim back and the next run retries. One audit row per run that deleted
// something, counts only; the log holds counts only.

/** Submissions listed per query; each is deleted in its own transaction. */
export const CONTACT_RETENTION_BATCH = 100;

export const CONTACT_RETENTION_ACTION = 'contact.retention';
export const CONTACT_RETENTION_TARGET = 'contact_submissions';

export interface ContactRetentionOutcome {
  submissions: number;
  uploads: number;
}

export interface ContactRetentionOptions {
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these submissions and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

export const purgeContactSubmissions = async (
  database: Database,
  store: WebUploadObjectStore,
  { batchSize = CONTACT_RETENTION_BATCH, signal, onlyIds }: ContactRetentionOptions = {},
): Promise<ContactRetentionOutcome> => {
  const outcome: ContactRetentionOutcome = { submissions: 0, uploads: 0 };
  const scope = uuidList(onlyIds);
  for (;;) {
    if (signal?.aborted) break;
    const due = await database.sql<{ id: string }[]>`
      SELECT c.id::text AS id FROM contact_submissions c
       WHERE c.retention_until < now()
         AND NOT has_legal_hold('contact_submission', c.id)
         AND (${scope}::uuid[] IS NULL OR c.id = ANY (${scope}::uuid[]))
       ORDER BY c.retention_until, c.id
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
          SELECT c.id::text AS id FROM contact_submissions c
           WHERE c.id = ${id}::uuid AND c.retention_until < now()
             AND NOT has_legal_hold('contact_submission', c.id)
           FOR UPDATE SKIP LOCKED`;
        if (!row) return null;
        const files = await tx<{ storage_key: string }[]>`
          SELECT storage_key FROM web_uploads
           WHERE attached_to_type = 'contact_submissions' AND attached_to_id = ${id}::uuid
           ORDER BY id
           FOR UPDATE`;
        for (const file of files) {
          await store.delete(file.storage_key, signal ? { signal } : {});
        }
        await tx`DELETE FROM web_uploads
                  WHERE attached_to_type = 'contact_submissions' AND attached_to_id = ${id}::uuid`;
        await tx`DELETE FROM contact_submissions WHERE id = ${id}::uuid`;
        return files.length;
      });
      if (uploads === null) continue;
      deleted += 1;
      outcome.submissions += 1;
      outcome.uploads += uploads;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (deleted === 0) break;
  }
  if (outcome.submissions > 0) {
    await database.sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
      VALUES ('system', ${CONTACT_RETENTION_ACTION}, ${CONTACT_RETENTION_TARGET}, NULL,
              jsonb_build_object('submissions', ${outcome.submissions}::int,
                                 'uploads', ${outcome.uploads}::int))`;
  }
  return outcome;
};

export interface ContactRetentionDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => WebUploadStorage;
  appEnv: string;
  /** Tests only: as `ContactRetentionOptions.onlyIds`. */
  onlyIds?: readonly string[];
}

export const createContactRetention = (deps: ContactRetentionDeps) =>
  defineJob({
    name: 'contact.retention',
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const store = openWebUploadStore('contact.retention', deps.storage(), deps.appEnv, logger);
      // No storage settings: nothing was purged (P-1336).
      if (!store) return { rows_affected: {} };
      const outcome = await purgeContactSubmissions(database, store, {
        ...(signal ? { signal } : {}),
        ...(deps.onlyIds ? { onlyIds: deps.onlyIds } : {}),
      });
      logger.info('contact submissions past retention deleted', {
        submissions: outcome.submissions,
        uploads: outcome.uploads,
      });
      // P-1336 (GAP-MOD16-56): the submissions deleted (their uploads go with them).
      return { rows_affected: { applications_contacts: outcome.submissions } };
    },
  });
