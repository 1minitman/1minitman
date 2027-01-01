import { type Database } from '@1minitman/db';
import {
  deleteListedWith,
  listObjectDeletionsSql,
  r2DeleteTimeoutMs,
} from '../media/object-deletions';
import { defineJob, type RetentionOutput } from '../platform/job';
import { quarantineObjects, storeRemover } from '../web-uploads/deletions';
import {
  openWebUploadStore,
  uuidList,
  type WebUploadObjectStore,
  type WebUploadStorage,
} from '../web-uploads/storage';

// `web_uploads.purge` (MOD-14-WRK-01, P-0567; TRX-352; plan §4.2, [TR §11]; coordinator,
// 15 Dec 2026): hourly, destructive, never run on demand (baseline catalogue). Deletes
//   (a) uploads attached to no submission and older than `web_uploads.orphan_hours` (24), pending
//       ones whose file never arrived included;
//   (b) uploads marked `infected` or `rejected_type`, at once, attached or not.
// An upload attached to a contact submission under a legal hold
// (`has_legal_hold('contact_submission', …)`) is kept. Each upload is claimed in its own
// transaction (FOR UPDATE SKIP LOCKED), which deletes the row, takes its id off the submission's
// `attachment_ids` and lists its quarantine object in media_object_deletions
// (`web_uploads_purge`). P-1406 (TRX-1181): the object is deleted once that commits, bounded by
// `vendors.r2.timeout_ms` (a missing one is fine); one that fails stays listed for the retry in
// `retention.purge` (counted in `objectsPending`). One audit row per deleted upload, written in the
// transaction that deletes it (P-1024, TRX-800), so a crash mid-run never leaves a deletion
// unaudited: its id, why it went and the orphan age, never its key or name. The log holds counts
// only.

export const ORPHAN_HOURS_KEY = 'web_uploads.orphan_hours';
export const ORPHAN_HOURS_MIN = 1;
export const ORPHAN_HOURS_MAX = 168;
/** Used when the key is missing or outside its bounds: the baseline's 24 h. */
export const ORPHAN_HOURS_FALLBACK = 24;
/** Uploads listed per query; each is deleted in its own transaction. */
export const WEB_UPLOAD_PURGE_BATCH = 100;

export const WEB_UPLOAD_PURGE_ACTION = 'web_uploads.purge';
export const WEB_UPLOAD_PURGE_TARGET = 'web_uploads';

/** The orphan age in hours, or null when the value is not a whole number within 1–168. */
export const parseOrphanHours = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= ORPHAN_HOURS_MIN &&
  value <= ORPHAN_HOURS_MAX
    ? value
    : null;

export interface WebUploadPurgeOutcome {
  hours: number;
  /** True when the config value was missing or refused and the fallback was used. */
  fallback: boolean;
  orphans: number;
  infected: number;
  rejectedType: number;
  /** P-1406: objects whose delete failed after commit; listed for the retry. */
  objectsPending: number;
}

export interface WebUploadPurgeOptions {
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these uploads and no others (the suites share a database). */
  onlyIds?: readonly string[];
  /** Tests only: the bound on one storage delete; otherwise `vendors.r2.timeout_ms`. */
  deleteTimeoutMs?: number;
}

interface ClaimedRow {
  storage_key: string;
  scan_status: string;
  attached_to_type: string | null;
  attached_to_id: string | null;
}

export const purgeWebUploads = async (
  database: Database,
  store: WebUploadObjectStore,
  {
    batchSize = WEB_UPLOAD_PURGE_BATCH,
    signal,
    onlyIds,
    deleteTimeoutMs,
  }: WebUploadPurgeOptions = {},
): Promise<WebUploadPurgeOutcome> => {
  const [config] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${ORPHAN_HOURS_KEY}`;
  const parsed = parseOrphanHours(config?.value);
  const hours = parsed ?? ORPHAN_HOURS_FALLBACK;
  const outcome: WebUploadPurgeOutcome = {
    hours,
    fallback: parsed === null,
    orphans: 0,
    infected: 0,
    rejectedType: 0,
    objectsPending: 0,
  };
  const timeoutMs = await r2DeleteTimeoutMs(database, deleteTimeoutMs);
  const scope = uuidList(onlyIds);
  for (;;) {
    if (signal?.aborted) break;
    const due = await database.sql<{ id: string }[]>`
      SELECT w.id::text AS id FROM web_uploads w
       WHERE ((w.attached_to_id IS NULL AND w.created_at < now() - make_interval(hours => ${hours}::int))
              OR w.scan_status IN ('infected', 'rejected_type'))
         AND (w.attached_to_type IS DISTINCT FROM 'contact_submissions'
              OR NOT has_legal_hold('contact_submission', w.attached_to_id))
         AND (${scope}::uuid[] IS NULL OR w.id = ANY (${scope}::uuid[]))
       ORDER BY w.created_at, w.id
       LIMIT ${batchSize}`;
    if (due.length === 0) break;
    let deleted = 0;
    for (const { id } of due) {
      if (signal?.aborted) break;
      const claimed = await database.sql.begin(async (tx) => {
        // Still due and not held: another run, a submit or a new hold may have come between.
        const [row] = await tx<ClaimedRow[]>`
          SELECT w.storage_key, w.scan_status, w.attached_to_type, w.attached_to_id::text AS attached_to_id
            FROM web_uploads w
           WHERE w.id = ${id}::uuid
             AND ((w.attached_to_id IS NULL AND w.created_at < now() - make_interval(hours => ${hours}::int))
                  OR w.scan_status IN ('infected', 'rejected_type'))
             AND (w.attached_to_type IS DISTINCT FROM 'contact_submissions'
                  OR NOT has_legal_hold('contact_submission', w.attached_to_id))
           FOR UPDATE SKIP LOCKED`;
        if (!row) return null;
        const listed = quarantineObjects([row.storage_key]);
        await listObjectDeletionsSql(tx, 'web_uploads_purge', listed);
        await tx`DELETE FROM web_uploads WHERE id = ${id}::uuid`;
        if (row.attached_to_type === 'contact_submissions') {
          await tx`UPDATE contact_submissions SET attachment_ids = array_remove(attachment_ids, ${id}::uuid)
                    WHERE id = ${row.attached_to_id}::uuid`;
        }
        const reason =
          row.scan_status === 'infected' || row.scan_status === 'rejected_type'
            ? row.scan_status
            : 'orphan';
        await tx`
          INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
          VALUES ('system', ${WEB_UPLOAD_PURGE_ACTION}, ${WEB_UPLOAD_PURGE_TARGET}, ${id},
                  jsonb_build_object('reason', ${reason}::text, 'orphan_hours', ${hours}::int))`;
        return { status: row.scan_status, listed };
      });
      if (claimed === null) continue;
      const { status } = claimed;
      const done = await deleteListedWith(
        database,
        storeRemover(store),
        claimed.listed,
        timeoutMs,
        signal,
      );
      outcome.objectsPending += done.failed;
      deleted += 1;
      if (status === 'infected') outcome.infected += 1;
      else if (status === 'rejected_type') outcome.rejectedType += 1;
      else outcome.orphans += 1;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (deleted === 0) break;
  }
  return outcome;
};

export interface WebUploadsPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => WebUploadStorage;
  appEnv: string;
  /** Tests only: as `WebUploadPurgeOptions.onlyIds`. */
  onlyIds?: readonly string[];
}

export const createWebUploadsPurge = (deps: WebUploadsPurgeDeps) =>
  defineJob({
    name: 'web_uploads.purge',
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const store = openWebUploadStore('web_uploads.purge', deps.storage(), deps.appEnv, logger);
      // No storage settings: nothing was purged (P-1336).
      if (!store) return { rows_affected: {} };
      const outcome = await purgeWebUploads(database, store, {
        ...(signal ? { signal } : {}),
        ...(deps.onlyIds ? { onlyIds: deps.onlyIds } : {}),
      });
      if (outcome.fallback) {
        logger.warn('web_uploads.orphan_hours missing or out of bounds: 24 h used', {
          hours: outcome.hours,
        });
      }
      logger.info('web uploads purged', {
        orphans: outcome.orphans,
        infected: outcome.infected,
        rejected_type: outcome.rejectedType,
        objects_pending: outcome.objectsPending,
      });
      // P-1336 (GAP-MOD16-56): the uploads deleted, orphaned, infected and of a refused type.
      return {
        rows_affected: { web_uploads: outcome.orphans + outcome.infected + outcome.rejectedType },
      };
    },
  });
