import { type Database } from '@1minitman/db';
import {
  deleteListedWith,
  listObjectDeletionsSql,
  r2DeleteTimeoutMs,
  type ListedObject,
} from '../media/object-deletions';
import { defineJob, type RetentionOutput } from '../platform/job';
import { quarantineObjects, storeRemover } from '../web-uploads/deletions';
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
// submission is claimed in its own transaction (FOR UPDATE SKIP LOCKED), which deletes its
// `web_uploads` rows and the submission and lists each upload's quarantine object in
// media_object_deletions (`contact_retention`). P-1406 (TRX-1181): the objects are deleted once
// that commits, each bounded by `vendors.r2.timeout_ms`; one that fails stays listed for the retry
// in `retention.purge` (counted in `objectsPending`). One audit row per run that deleted
// something, counts only; the log holds counts only.

/** Submissions listed per query; each is deleted in its own transaction. */
export const CONTACT_RETENTION_BATCH = 100;

export const CONTACT_RETENTION_ACTION = 'contact.retention';
export const CONTACT_RETENTION_TARGET = 'contact_submissions';

export interface ContactRetentionOutcome {
  submissions: number;
  uploads: number;
  /** P-1406: upload objects whose delete failed after commit; listed for the retry. */
  objectsPending: number;
}

export interface ContactRetentionOptions {
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these submissions and no others (the suites share a database). */
  onlyIds?: readonly string[];
  /** Tests only: the bound on one storage delete; otherwise `vendors.r2.timeout_ms`. */
  deleteTimeoutMs?: number;
}

export const purgeContactSubmissions = async (
  database: Database,
  store: WebUploadObjectStore,
  {
    batchSize = CONTACT_RETENTION_BATCH,
    signal,
    onlyIds,
    deleteTimeoutMs,
  }: ContactRetentionOptions = {},
): Promise<ContactRetentionOutcome> => {
  const outcome: ContactRetentionOutcome = { submissions: 0, uploads: 0, objectsPending: 0 };
  const timeoutMs = await r2DeleteTimeoutMs(database, deleteTimeoutMs);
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
      const objects = await database.sql.begin(async (tx): Promise<ListedObject[] | null> => {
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
        const listed = quarantineObjects(files.map((f) => f.storage_key));
        await listObjectDeletionsSql(tx, 'contact_retention', listed);
        await tx`DELETE FROM web_uploads
                  WHERE attached_to_type = 'contact_submissions' AND attached_to_id = ${id}::uuid`;
        await tx`DELETE FROM contact_submissions WHERE id = ${id}::uuid`;
        return listed;
      });
      if (objects === null) continue;
      deleted += 1;
      outcome.submissions += 1;
      outcome.uploads += objects.length;
      const done = await deleteListedWith(
        database,
        storeRemover(store),
        objects,
        timeoutMs,
        signal,
      );
      outcome.objectsPending += done.failed;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (deleted === 0) break;
  }
  if (outcome.submissions > 0) {
    await database.sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
      VALUES ('system', ${CONTACT_RETENTION_ACTION}, ${CONTACT_RETENTION_TARGET}, NULL,
              jsonb_build_object('submissions', ${outcome.submissions}::int,
                                 'uploads', ${outcome.uploads}::int,
                                 'objects_pending', ${outcome.objectsPending}::int))`;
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
        objects_pending: outcome.objectsPending,
      });
      // P-1336 (GAP-MOD16-56): the submissions deleted (their uploads go with them).
      return { rows_affected: { applications_contacts: outcome.submissions } };
    },
  });
