import { withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { TOMBSTONE_RULED, unsignedCounselRows } from '../erasure/manifest';
import { eraseMemberRows, type StepCounts } from '../erasure/steps';
import type { ExportStorage } from '../exports/settings';
import { freezeEvidence } from '../evidence/freeze';
import { purgeMemberMedia } from '../media/purge';
import type { MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

/** Deletions handled per run; the next run takes the rest. */
export const ERASURE_RUN_BATCH = 25;

/** The longest error text kept on the deletion (0209's check): a code and a class, never data. */
const ERROR_MAX = 200;

export class ErasureRefusedError extends Error {
  constructor(reasons: readonly string[]) {
    super(`erasure.run refuses to run outside local, test and staging: ${reasons.join('; ')}`);
    this.name = 'ErasureRefusedError';
  }
}

/**
 * The environments erasure may run in before counsel signs (review of #677: fail closed). Every
 * other value — production, dev, demo, an unknown or a missing APP_ENV — is gated.
 */
export const ERASURE_UNGATED_ENVS: readonly string[] = ['local', 'test', 'staging'];

/**
 * The production gate (coordinator, 18 Dec 2026): erasure is destructive and the tombstone and the
 * counsel rows are proposals. Answers the reasons it may not run: none in an ungated environment;
 * anywhere else, one for each open item, so an unknown environment is refused like production.
 */
export const productionRefusals = (
  appEnv: string,
  gate: { tombstoneRuled: boolean; unsignedCounsel: number } = {
    tombstoneRuled: TOMBSTONE_RULED,
    unsignedCounsel: unsignedCounselRows().length,
  },
): string[] => {
  if (ERASURE_UNGATED_ENVS.includes(appEnv)) return [];
  const reasons: string[] = [];
  if (!gate.tombstoneRuled) reasons.push('the tombstone (GAP-DB06-01, TRX-094) is not ruled');
  if (gate.unsignedCounsel > 0)
    reasons.push(`${gate.unsignedCounsel} erasure manifest rows await counsel's signature`);
  return reasons;
};

export interface ErasureRunDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  media: () => MediaStorage;
  exports: () => ExportStorage;
  /** Read when each run starts (fail closed: unset or empty is gated like production). */
  appEnv: () => string | undefined;
}

export interface ErasureRunCounts {
  executed: number;
  held: number;
  failed: number;
  /** Assets whose objects went; evidence and held assets stay. */
  media: number;
  exports: number;
}

interface DueDeletion {
  id: string;
  user_id: string;
  keep_face_fingerprint: boolean;
}

const isHeld = async (database: Database, member: string) => {
  const [row] = (await database.db.execute(sql`
    SELECT has_legal_hold('user', ${member}::uuid) AS held`)) as unknown as { held: boolean }[];
  return row?.held === true;
};

const recordHeld = (database: Database, id: string) =>
  database.db.execute(sql`
    UPDATE account_deletions SET last_held_at = now(), held_count = held_count + 1
     WHERE id = ${id}::uuid`);

/** An error's code (PostgreSQL's SQLSTATE) and class only: messages can quote member data. */
export const errorLabel = (error: unknown) => {
  // drizzle wraps the driver's error: the SQLSTATE is on the cause.
  const codeOf = (value: unknown): string | null =>
    typeof value === 'object' && value !== null && 'code' in value
      ? String((value as { code: unknown }).code)
      : null;
  const cause = error instanceof Error ? error.cause : undefined;
  const code = codeOf(error) ?? codeOf(cause);
  const name = error instanceof Error ? error.name : typeof error;
  return (code ? `${code} ${name}` : name).slice(0, ERROR_MAX);
};

type Outcome =
  | { kind: 'executed'; counts: StepCounts; media: number; exports: number }
  | { kind: 'held' }
  | { kind: 'gone' };

/**
 * One deletion, in DB-06 §6.4's order, every step idempotent so a crash leaves the account more
 * erased, never less:
 *   1. a legal hold on the member skips it (MOD-16 rule 19), counted on the row;
 *   2. the export archives leave the `exports` bucket, the hold re-checked immediately before;
 *      then the report and appeal evidence that points at the member's media is frozen
 *      (evidence/freeze.ts; P-1063, coordinator's ruling): the copies are evidence, kept for its
 *      12-month retention, and a copy that cannot be written fails the attempt before any row or
 *      object goes, so it is retried;
 *   3. one transaction: the deletion locked and still scheduled and due, the hold checked once more,
 *      then every row (erasure/steps.ts), the media soft-deleted, the deletion `executed`;
 *   4. the media objects go asset by asset (media/purge.ts), each re-checking evidence and the hold
 *      immediately before its objects are deleted.
 * Residual race (accepted, coordinator 18 Dec 2026): a hold placed after step 2's re-check and
 * before step 3's finds the export archives already gone; the rows and the media are still kept.
 */
const eraseOne = async (
  database: Database,
  deps: { media: MediaStorage; exports: ExportStorage },
  due: DueDeletion,
  signal?: AbortSignal,
  afterArchives?: () => Promise<void>,
): Promise<Outcome> => {
  const member = due.user_id;
  if (await isHeld(database, member)) return { kind: 'held' };

  const deletedKeys = new Set<string>();
  if (deps.exports.ok) {
    const archives = (await database.db.execute(sql`
      SELECT storage_key FROM data_export_requests
       WHERE user_id = ${member}::uuid AND storage_key IS NOT NULL`)) as unknown as {
      storage_key: string;
    }[];
    for (const { storage_key } of archives) {
      if (await isHeld(database, member)) return { kind: 'held' };
      await deleteObject(deps.exports.target, storage_key, signal ? { signal } : {});
      deletedKeys.add(storage_key);
    }
  }
  await afterArchives?.();

  if (deps.media.ok) {
    const frozen = await freezeEvidence(database, deps.media, {
      memberId: member,
      ...(signal ? { signal } : {}),
    });
    if (frozen.failed > 0) throw new Error('evidence freeze failed');
  }

  const result = await withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT id FROM account_deletions
       WHERE id = ${due.id}::uuid AND status = 'scheduled' AND scheduled_for <= now()
         FOR UPDATE SKIP LOCKED`)) as unknown as { id: string }[];
    if (!row) return null;
    const [hold] = (await tx.execute(sql`
      SELECT has_legal_hold('user', ${member}::uuid) AS held`)) as unknown as { held: boolean }[];
    if (hold?.held) return 'held' as const;
    return eraseMemberRows(tx, {
      deletionId: due.id,
      member,
      keepFaceFingerprint: due.keep_face_fingerprint,
    });
  });
  if (result === null) return { kind: 'gone' };
  if (result === 'held') return { kind: 'held' };

  // Archives recorded after step 2 by a build that finished in between (P-0708).
  if (deps.exports.ok) {
    for (const key of result.exportKeys) {
      if (deletedKeys.has(key)) continue;
      await deleteObject(deps.exports.target, key, signal ? { signal } : {});
      deletedKeys.add(key);
    }
  }
  const mediaPurged = deps.media.ok
    ? await purgeMemberMedia(database, deps.media.targets, member, signal)
    : 0;
  return { kind: 'executed', counts: result.counts, media: mediaPurged, exports: deletedKeys.size };
};

/** Every scheduled deletion now due, least recently held first, so held ones never starve the rest. */
export const runErasure = async (
  database: Database,
  deps: { media: MediaStorage; exports: ExportStorage },
  {
    signal,
    logger,
    onlyIds,
    afterArchives,
  }: {
    signal?: AbortSignal;
    logger?: Logger;
    onlyIds?: readonly string[];
    /** Tests only: runs between the archive deletes and the transaction, the window of P-0708. */
    afterArchives?: () => Promise<void>;
  } = {},
): Promise<ErasureRunCounts> => {
  const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
  const due = (await database.db.execute(sql`
    SELECT id::text AS id, user_id::text AS user_id, keep_face_fingerprint
      FROM account_deletions
     WHERE status = 'scheduled' AND scheduled_for <= now()
       AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
     ORDER BY last_held_at NULLS FIRST, scheduled_for, id
     LIMIT ${ERASURE_RUN_BATCH}`)) as unknown as DueDeletion[];
  const counts: ErasureRunCounts = { executed: 0, held: 0, failed: 0, media: 0, exports: 0 };
  for (const deletion of due) {
    if (signal?.aborted) break;
    try {
      const outcome = await eraseOne(database, deps, deletion, signal, afterArchives);
      if (outcome.kind === 'held') {
        await recordHeld(database, deletion.id);
        counts.held += 1;
      } else if (outcome.kind === 'executed') {
        counts.executed += 1;
        counts.media += outcome.media;
        counts.exports += outcome.exports;
      }
    } catch (error) {
      counts.failed += 1;
      const label = errorLabel(error);
      await database.db.execute(sql`
        UPDATE account_deletions SET attempts = attempts + 1, failed_at = now(), error = ${label}
         WHERE id = ${deletion.id}::uuid`);
      logger?.error('erasure failed; retried next run', { deletion: deletion.id, error: label });
    }
  }
  return counts;
};

/**
 * `erasure.run` (MOD-16-WRK-02 part two, P-0697; TRX-474; [TR §11]; 1MM-DB-06 §6): daily
 * (migration 0209). Destructive: never run on demand. Refuses to run in production until the
 * tombstone is ruled and counsel signs the manifest. Without storage settings it runs only in
 * `local` (the objects wait for retention.purge); elsewhere it fails before touching a row.
 */
export const createErasureRun = (deps: ErasureRunDeps) =>
  defineJob({
    name: 'erasure.run',
    async handle(_payload, { database, logger, signal }) {
      const appEnv = deps.appEnv() ?? '';
      const refusals = productionRefusals(appEnv);
      if (refusals.length > 0) throw new ErasureRefusedError(refusals);
      const media = deps.media();
      const exports = deps.exports();
      const missing = [...(media.ok ? [] : media.missing), ...(exports.ok ? [] : exports.missing)];
      if (missing.length > 0 && appEnv !== 'local') {
        throw new Error(`erasure.run is not configured: set ${missing.join(', ')}`);
      }
      if (missing.length > 0)
        logger.warn('erasure.run objects skipped: not configured', { missing });
      const counts = await runErasure(
        database,
        { media, exports },
        signal ? { signal, logger } : { logger },
      );
      if (counts.executed + counts.held + counts.failed > 0)
        logger.info('erasure run', { ...counts });
    },
  });
