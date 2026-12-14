import { withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { mediaStorageFromProcess, type MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';

/** The config key of the purge age, and its bounds (migration 0114; GAP-MOD04-28). */
export const EVIDENCE_PURGE_DAYS_KEY = 'media.evidence_unattached_days';
export const EVIDENCE_PURGE_DAYS_MIN = 1;
export const EVIDENCE_PURGE_DAYS_MAX = 3650;

/** Assets per transaction, and at most this many transactions in one run. */
export const EVIDENCE_PURGE_BATCH = 50;
export const EVIDENCE_PURGE_MAX_BATCHES = 40;

/** The two buckets an evidence object can be in (P-0503: originals once processed). */
export type EvidenceBucket = 'originals' | 'quarantine';

/** Deletes one object; deleting an object that is not there succeeds. */
export interface EvidenceObjects {
  delete(bucket: EvidenceBucket, key: string, options?: { signal?: AbortSignal }): Promise<void>;
}

export type EvidenceObjectsResult =
  { ok: true; objects: EvidenceObjects } | { ok: false; missing: string[] };

/** The objects port over the worker's media buckets (MOD-04-WRK-01's settings). */
export const evidenceObjectsFrom = (storage: MediaStorage): EvidenceObjectsResult =>
  storage.ok
    ? {
        ok: true,
        objects: {
          delete: (bucket, key, options) =>
            deleteObject(storage.targets[bucket], key, options ?? {}),
        },
      }
    : { ok: false, missing: storage.missing };

export const evidenceObjectsFromProcess = (
  source: Record<string, string | undefined> = process.env,
): EvidenceObjectsResult => evidenceObjectsFrom(mediaStorageFromProcess(source));

/**
 * The purge age from `remote_config`. Not set (JSON null) means "purge nothing" (an owner item);
 * any other value outside the key's bounds is refused, so a bad edit never purges fresh evidence.
 */
export const parseEvidencePurgeDays = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= EVIDENCE_PURGE_DAYS_MIN &&
    value <= EVIDENCE_PURGE_DAYS_MAX
  ) {
    return value;
  }
  throw new Error(
    `${EVIDENCE_PURGE_DAYS_KEY} must be empty or a whole number of days from 1 to 3650`,
  );
};

export interface EvidencePurgeOptions {
  objects: EvidenceObjects;
  now?: Date;
  signal?: AbortSignal;
  /** Tests only: assets per transaction. */
  batchSize?: number;
  /** Tests only: consider these assets and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

export interface EvidencePurgeOutcome {
  /** The age in days, or null when the key is not set and nothing is purged. */
  days: number | null;
  deleted: number;
  batches: number;
}

/**
 * Deletes every evidence upload that no age check, appeal or report uses, older than
 * `media.evidence_unattached_days` (P-0505, migration 0114; closes GAP-MOD04-28). Per transaction:
 * claim_unattached_evidence() locks a batch (SKIP LOCKED, so two runs never share an asset), each
 * object is deleted from `originals` and, for a stray raw upload, `quarantine` (a missing object
 * counts as gone), then finish_evidence_purge() deletes the rows checked again. A storage failure
 * rolls the batch back; a commit that fails after the objects went leaves rows the next run takes
 * again.
 */
export const purgeUnattachedEvidence = async (
  database: Database,
  options: EvidencePurgeOptions,
): Promise<EvidencePurgeOutcome> => {
  const [config] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${EVIDENCE_PURGE_DAYS_KEY}`;
  if (!config) throw new Error(`${EVIDENCE_PURGE_DAYS_KEY} is missing`);
  const days = parseEvidencePurgeDays(config.value);
  const outcome: EvidencePurgeOutcome = { days, deleted: 0, batches: 0 };
  if (days === null) return outcome;
  const now = options.now ?? new Date();
  const before = new Date(now.getTime() - days * 86_400_000).toISOString();
  const batch = options.batchSize ?? EVIDENCE_PURGE_BATCH;
  const only = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
  const signal = options.signal;
  for (let i = 0; i < EVIDENCE_PURGE_MAX_BATCHES; i += 1) {
    if (signal?.aborted) break;
    const claimed = await withWorkerTx(database, async (tx) => {
      const rows = (await tx.execute(sql`
        SELECT o_id::text AS id, o_storage_key AS key
          FROM claim_unattached_evidence(${before}::timestamptz, ${batch}::int, ${only}::uuid[])`)) as unknown as {
        id: string;
        key: string;
      }[];
      if (rows.length === 0) return 0;
      for (const row of rows) {
        await options.objects.delete('originals', row.key, signal ? { signal } : {});
        await options.objects.delete('quarantine', row.key, signal ? { signal } : {});
      }
      const ids = `{${rows.map((row) => row.id).join(',')}}`;
      const [done] = (await tx.execute(sql`
        SELECT finish_evidence_purge(${ids}::uuid[], ${before}::timestamptz) AS n`)) as unknown as {
        n: number;
      }[];
      outcome.deleted += Number(done?.n ?? 0);
      return rows.length;
    });
    if (claimed === 0) break;
    outcome.batches += 1;
    if (claimed < batch) break;
  }
  return outcome;
};

export interface EvidencePurgeDeps {
  objects: () => EvidenceObjectsResult;
  appEnv: string;
  /** Tests only: run options (the database is shared in CI). */
  run?: Pick<EvidencePurgeOptions, 'now' | 'batchSize' | 'onlyIds'>;
}

/** `media.evidence_purge`: daily (`worker_jobs.cron`, migration 0114). Logs counts only. */
export const createEvidencePurge = (deps: EvidencePurgeDeps) =>
  defineJob({
    name: 'media.evidence_purge',
    async handle(_payload, { database, logger, signal }) {
      const [config] = await database.sql<{ value: unknown }[]>`
        SELECT value FROM remote_config WHERE key = ${EVIDENCE_PURGE_DAYS_KEY}`;
      if (parseEvidencePurgeDays(config?.value ?? null) === null) {
        logger.info('media.evidence_purge skipped: media.evidence_unattached_days is not set');
        return;
      }
      const storage = deps.objects();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('media.evidence_purge skipped: not configured', { missing: storage.missing });
          return;
        }
        throw new Error(
          `media.evidence_purge is not configured: set ${storage.missing.join(', ')}`,
        );
      }
      const outcome = await purgeUnattachedEvidence(database, {
        ...deps.run,
        objects: storage.objects,
        ...(signal ? { signal } : {}),
      });
      logger.info('media.evidence_purge finished', { ...outcome });
    },
  });

export const evidencePurge = createEvidencePurge({
  objects: evidenceObjectsFromProcess,
  appEnv: process.env.APP_ENV ?? 'local',
});
