import { withWorkerTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  ERASURE_RUN_BATCH,
  ErasureRefusedError,
  erasureStorage,
  errorLabel,
  productionRefusals,
  runErasure,
  type ErasureRunDeps,
} from '../jobs/erasure-run';
import type { JobDefinition } from '../platform/job';
import type { Logger } from '../platform/logger';
import { entrySignature, listErasureLog, type ErasureLogEntry } from './log';

// The erasure replay after a restore (P-1060, TRX-836; 1MM-DB-06 §10.2; 1MM-DB-05 §13): every
// erasure in the log (log.ts) whose member is not a tombstone in the restored database is scheduled
// again, due now, and run through `runErasure` (legal holds still apply); then every purge runs once.
// Run by `src/cli/replay-erasures.ts` before the restored database serves traffic.

/**
 * The jobs that delete by age or by an erasure, run once after the replay (names in `jobs`, the
 * registry). `retention.purge` is last: it deletes the objects of media the others soft-deleted.
 */
export const PURGE_JOBS: readonly string[] = [
  'sensitive.erase',
  'messages.purge',
  'intro.audio.purge',
  'liveness.purge',
  'exports.purge',
  'exports.admin.purge',
  'newsletter.purge',
  'waitlist.purge',
  'contact.retention',
  'applications.purge',
  'web_uploads.purge',
  'auth.onboarding.purge',
  'safety.location.purge',
  'cooldowns.purge',
  'ip_rollups.purge',
  'media.evidence_purge',
  'lapse.purge',
  'partitions.retain',
  'retention.purge',
];

/** The PURGE_JOBS definitions from a registry, in PURGE_JOBS order. Throws on a missing name. */
export const purgeJobsFrom = (registry: readonly JobDefinition[]): JobDefinition[] =>
  PURGE_JOBS.map((name) => {
    const job = registry.find((candidate) => candidate.name === name);
    if (!job) throw new Error(`replay: no job named ${name}`);
    return job;
  });

export interface ReplayDeps extends ErasureRunDeps {
  /** The purges to run once after the erasures (`purgeJobsFrom(jobs)`). */
  purges: readonly JobDefinition[];
}

export interface ReplayCounts {
  /** Distinct erasures in the log. */
  logged: number;
  /** Log objects that are not a valid entry (skipped). */
  malformed: number;
  /** Erasures executed again in this database. */
  replayed: number;
  /** Members already a tombstone here, or not in this database at all. */
  alreadyErased: number;
  /** Erasures skipped under a legal hold (also counted in `failed`). */
  held: number;
  /** Everything not done: failed or held erasures, mismatched rows and failed purges. */
  failed: number;
  purgesRun: number;
  /** Purges that threw (also counted in `failed`). */
  purgesFailed: number;
  /**
   * Entries executed before the dump for a member this database holds live (review of #1028):
   * the dump should already hold them erased, so the entry is suspect and never acted on. Also
   * counted in `failed`.
   */
  beforeDump: number;
  /** With `dryRun`: the members a real run would erase again. */
  wouldReplay: number;
  /**
   * P-1064 (TRX-840): with `ERASURE_LOG_HMAC_KEY` set, entries with no signature, or a wrong one,
   * are refused and never acted on (also counted in `failed`).
   */
  unsigned: number;
  badSignature: number;
}

interface DeletionRow {
  id: string;
  user_id: string;
  status: string;
}

/** Makes a scheduled deletion due now, inside its schedule CHECK (ck_deletion_schedule, 0196). */
const makeDue = (tx: Tx, id: string) =>
  tx.execute(sql`
    UPDATE account_deletions
       SET requested_at = now() - interval '14 days', scheduled_for = now()
     WHERE id = ${id}::uuid AND scheduled_for > now()`);

/**
 * The member's deletion, scheduled and due: the logged row when it is here, else the member's
 * scheduled row, else a new `admin_erase` row under the logged id (so a second replay finds it).
 * Null when the logged row belongs to another member (never touched).
 */
const ensureDue = (database: Database, entry: ErasureLogEntry) =>
  withWorkerTx(database, async (tx) => {
    const [logged] = (await tx.execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, status::text AS status
        FROM account_deletions WHERE id = ${entry.deletion_id}::uuid
         FOR UPDATE`)) as unknown as DeletionRow[];
    if (logged && logged.user_id !== entry.user_id) return null;
    if (logged?.status === 'scheduled') {
      await makeDue(tx, logged.id);
      return logged.id;
    }
    const [scheduled] = (await tx.execute(sql`
      SELECT id::text AS id FROM account_deletions
       WHERE user_id = ${entry.user_id}::uuid AND status = 'scheduled'
         FOR UPDATE`)) as unknown as { id: string }[];
    if (scheduled) {
      await makeDue(tx, scheduled.id);
      return scheduled.id;
    }
    if (logged) {
      await tx.execute(sql`
        UPDATE account_deletions
           SET status = 'scheduled', cancelled_at = NULL, executed_at = NULL,
               erasure_logged_at = NULL
         WHERE id = ${logged.id}::uuid`);
      await makeDue(tx, logged.id);
      return logged.id;
    }
    await tx.execute(sql`
      INSERT INTO account_deletions (id, user_id, source, reauth_method, requested_at, scheduled_for)
      VALUES (${entry.deletion_id}::uuid, ${entry.user_id}::uuid, 'admin_erase', NULL, now(), now())`);
    return entry.deletion_id;
  });

/**
 * Replays the erasure log into this (restored) database, then runs every purge once. Refused in
 * production until erasure itself may run there, and without the erasure log anywhere; the media
 * and exports buckets are required outside `local`, as for `erasure.run`. Idempotent: a second
 * run finds every logged member a tombstone and only runs the purges again.
 */
export const replayErasures = async (
  database: Database,
  deps: ReplayDeps,
  {
    logger,
    signal,
    since,
    dryRun = false,
  }: {
    logger: Logger;
    signal?: AbortSignal;
    /**
     * When the restored dump was taken (review of #1028). Only erasures executed after it are
     * replayed; an earlier entry for a live member is refused, as anyone holding the backups token
     * could have written it.
     */
    since: Date;
    /** Count only: nothing is scheduled, erased or purged. Run first (DB-05 §13.3). */
    dryRun?: boolean;
  },
): Promise<ReplayCounts> => {
  if (Number.isNaN(since.getTime())) throw new Error('replay needs the dump time (since)');
  const appEnv = deps.appEnv() ?? '';
  const refusals = productionRefusals(appEnv);
  if (refusals.length > 0) throw new ErasureRefusedError(refusals);
  const storage = erasureStorage(deps, appEnv, logger);
  if (!storage.log.ok) {
    throw new Error(`replay needs the erasure log: set ${storage.log.missing.join(', ')}`);
  }

  const { entries, malformed } = await listErasureLog(storage.log.target, signal);
  // A replayed erasure is logged again under its new time: one entry per deletion is enough.
  // P-1064: with the key set, only validly signed entries are acted on.
  const key = storage.log.hmacKey;
  let unsigned = 0;
  let badSignature = 0;
  const trusted = key
    ? entries.filter((entry) => {
        // During a rotation an entry signed with the replaced key still counts (DB-05 §13.3).
        const previous = storage.log.ok ? storage.log.hmacPreviousKey : undefined;
        const current = entrySignature(entry, key);
        const signature =
          current !== 'valid' && previous && entrySignature(entry, previous) === 'valid'
            ? 'valid'
            : current;
        if (signature === 'absent') unsigned += 1;
        if (signature === 'invalid') badSignature += 1;
        return signature === 'valid';
      })
    : entries;
  if (unsigned + badSignature > 0) {
    logger.error('replay: log entries without a valid signature are refused', {
      unsigned,
      bad_signature: badSignature,
    });
  }
  const unique = new Map(trusted.map((entry) => [entry.deletion_id, entry]));
  const counts: ReplayCounts = {
    logged: unique.size,
    malformed,
    replayed: 0,
    alreadyErased: 0,
    held: 0,
    failed: 0,
    purgesRun: 0,
    purgesFailed: 0,
    beforeDump: 0,
    wouldReplay: 0,
    unsigned,
    badSignature,
  };
  counts.failed += unsigned + badSignature;

  const due: string[] = [];
  for (const entry of unique.values()) {
    if (signal?.aborted) break;
    const [user] = (await database.db.execute(sql`
      SELECT status::text AS status FROM users WHERE id = ${entry.user_id}::uuid`)) as unknown as {
      status: string;
    }[];
    if (!user || user.status === 'deleted') {
      counts.alreadyErased += 1;
      continue;
    }
    if (new Date(entry.executed_at).getTime() < since.getTime()) {
      counts.beforeDump += 1;
      counts.failed += 1;
      logger.error('replay: an entry from before the dump names a live member; not acted on', {
        deletion: entry.deletion_id,
      });
      continue;
    }
    if (dryRun) {
      counts.wouldReplay += 1;
      continue;
    }
    try {
      const id = await ensureDue(database, entry);
      if (id === null) {
        counts.failed += 1;
        logger.error('replay: the logged deletion belongs to another member', {
          deletion: entry.deletion_id,
        });
      } else due.push(id);
    } catch (error) {
      counts.failed += 1;
      logger.error('replay: the deletion could not be scheduled', {
        deletion: entry.deletion_id,
        error: errorLabel(error),
      });
    }
  }

  for (let i = 0; i < due.length; i += ERASURE_RUN_BATCH) {
    if (signal?.aborted) break;
    const onlyIds = due.slice(i, i + ERASURE_RUN_BATCH);
    const run = await runErasure(database, storage, {
      onlyIds,
      logger,
      ...(signal ? { signal } : {}),
    });
    counts.replayed += run.executed;
    counts.held += run.held;
    counts.failed +=
      run.failed + run.held + (onlyIds.length - run.executed - run.held - run.failed);
  }

  if (dryRun) return counts;
  for (const job of deps.purges) {
    if (signal?.aborted) break;
    try {
      await job.handle({}, { database, logger, ...(signal ? { signal } : {}) });
      counts.purgesRun += 1;
    } catch (error) {
      counts.purgesFailed += 1;
      counts.failed += 1;
      logger.error('replay: a purge failed', { job: job.name, error: errorLabel(error) });
    }
  }
  return counts;
};
