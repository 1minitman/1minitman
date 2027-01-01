import { allowIdle, idleAllowanceMs, withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { bounded, EVIDENCE_DELETE_TIMEOUT_MS } from '../jobs/evidence-purge';
import { variantKeys } from '../media/purge';
import {
  deleteEvidenceObject,
  evidenceTargetsOf,
  type EvidenceTargets,
  type MediaStorage,
  type MediaTargets,
} from '../media/settings';

/**
 * The media targets (variants), with the evidence targets for the ID's own file when they differ
 * (P-1258, TRX-1032: the evidence token and bucket); absent, the media ones.
 */
export type AgeCheckIdTargets = MediaTargets & { evidence?: EvidenceTargets };
import type { JobContext } from '../platform/job';
import { readAgeCheckIdDays } from './age-check-id-days';
import { releaseEvidenceAssets } from './evidence-release';
import { rowsByRuleOf, type RetentionCounts, type RetentionPart } from './parts';

// The age-check ID part of `retention.purge` (P-1053; TRX-829; migration 0310). 1MM-DB-06 §4
// keeps the ID a member sent for an age check "12 months after the decision" (basis: Counsel);
// `retention.age_check_id_days` (0310: 365, bounded 1..365, set by counsel) holds the period.
//
// Due: a decided request (`passed`, `failed` or `expired`; every one has `decided_at`) whose
// `decided_at` is older than the days and that still names an ID (`media_id`). An open request, or
// one decided within the window, is never due. Kept, and counted in `held`, while a legal hold
// covers it (has_legal_hold() counts a hold waiting for approval, 0001), as the other evidence
// parts keep theirs: on the member (`user`), or on a report of the request's case (legal holds
// have no case scope, so the case is held through its subject and its reports).
// One request per transaction: it is claimed (`FOR UPDATE SKIP LOCKED`) and still due, its
// `media_id` is cleared, and its asset is released the way report and appeal evidence release
// theirs (evidence-release.ts: soft-deleted when nothing else refers to it; the media part removes
// the row on a later run). A released asset's objects are deleted at once, from `quarantine`,
// `originals` and `variants` (a missing object counts as deleted; each call bounded), before the
// transaction commits, so a storage failure rolls the claim back and the ID stays for the next
// run. An asset another record still refers to (report or appeal evidence) keeps its objects with
// that record. Its first run also takes every ID already past the window: no data migration is
// needed. Counts only, never ids.

/** Requests claimed per query; the part loops until none is left. */
export const AGE_CHECK_ID_BATCH = 100;

export interface AgeCheckIdCounts {
  /** IDs taken off their request (`media_id` cleared). */
  purged: number;
  /** Their assets soft-deleted, with their objects deleted. */
  assetsReleased: number;
  /** IDs due but kept by a legal hold. */
  held: number;
}

export interface AgeCheckIdOptions {
  signal?: AbortSignal;
  /** Tests only: rows per query. */
  batchSize?: number;
  /** Tests only: the bound on one storage delete. */
  deleteTimeoutMs?: number;
  /** Tests only: consider these requests and no others (the suites share a database). */
  onlyRequestIds?: readonly string[];
}

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

/** Request `r` holds an ID past its retention, within the test scope. */
const dueOf = (days: number, scope: string | null) =>
  sql`r.status IN ('passed', 'failed', 'expired')
      AND r.decided_at IS NOT NULL
      AND r.decided_at < now() - make_interval(days => ${days}::int)
      AND r.media_id IS NOT NULL
      AND (${scope}::uuid[] IS NULL OR r.id = ANY (${scope}::uuid[]))`;

/** What keeps the ID of request `r`. */
const held = sql`(
  has_legal_hold('user', r.user_id)
  OR (r.case_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM moderation_cases c
         WHERE c.id = r.case_id
           AND ((c.subject_user_id IS NOT NULL AND has_legal_hold('user', c.subject_user_id))
                OR EXISTS (SELECT 1 FROM reports rp
                            WHERE ((c.source_table = 'reports' AND c.source_id = rp.id)
                                   OR rp.case_id = c.id)
                              AND has_legal_hold('report', rp.id))))))`;

interface Claimed {
  media_id: string;
  storage_key: string | null;
  variants: unknown;
}

/** One request in its own transaction; answers whether its ID was taken and its asset released. */
const purgeOne = (
  database: Database,
  targets: AgeCheckIdTargets,
  id: string,
  due: ReturnType<typeof dueOf>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ purged: boolean; released: boolean }> =>
  withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT r.media_id::text AS media_id, m.storage_key, m.variants
        FROM age_verification_requests r LEFT JOIN media_assets m ON m.id = r.media_id
       WHERE r.id = ${id}::uuid AND ${due} AND NOT ${held}
       FOR UPDATE OF r SKIP LOCKED`)) as unknown as Claimed[];
    if (!row) return { purged: false, released: false };
    await tx.execute(
      sql`UPDATE age_verification_requests SET media_id = NULL WHERE id = ${id}::uuid`,
    );
    const released = (await releaseEvidenceAssets(tx, [row.media_id])) > 0;
    if (released && row.storage_key) {
      const key = row.storage_key;
      const remove = (target: MediaTargets[keyof MediaTargets], objectKey: string) =>
        bounded((bound) => deleteObject(target, objectKey, { signal: bound }), timeoutMs, signal);
      // The raw query hands jsonb back as text.
      const variants: unknown =
        typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants;
      // P-1390: the R2 deletes run back to back inside this transaction, each bounded by the run's
      // R2 timeout; P-1393 runs them after it.
      await allowIdle(
        tx,
        idleAllowanceMs(timeoutMs, 2 + variantKeys(variants).length),
        'evidence deletes in R2',
      );
      // P-1258 (TRX-1032): the file itself with the evidence targets, both buckets it may be in.
      const evidence = targets.evidence ?? targets;
      for (const bucket of ['quarantine', 'originals'] as const) {
        await bounded(
          (bound) => deleteEvidenceObject(evidence, bucket, key, { signal: bound }),
          timeoutMs,
          signal,
        );
      }
      for (const variant of variantKeys(variants)) await remove(targets.variants, variant);
    }
    return { purged: true, released };
  });

/** Takes every due ID, batch by batch, until a batch takes nothing or the signal aborts. */
export const purgeAgeCheckIds = async (
  database: Database,
  targets: AgeCheckIdTargets,
  {
    signal,
    batchSize = AGE_CHECK_ID_BATCH,
    deleteTimeoutMs = EVIDENCE_DELETE_TIMEOUT_MS,
    onlyRequestIds,
  }: AgeCheckIdOptions = {},
): Promise<AgeCheckIdCounts> => {
  const days = await readAgeCheckIdDays(database.db);
  const due = dueOf(days, uuidLiteral(onlyRequestIds));
  const counts: AgeCheckIdCounts = { purged: 0, assetsReleased: 0, held: 0 };
  for (;;) {
    if (signal?.aborted) break;
    const ids = (await database.db.execute(sql`
      SELECT r.id::text AS id FROM age_verification_requests r
       WHERE ${due} AND NOT ${held}
       ORDER BY r.decided_at, r.id LIMIT ${batchSize}`)) as unknown as { id: string }[];
    if (ids.length === 0) break;
    let batch = 0;
    for (const { id } of ids) {
      if (signal?.aborted) break;
      const done = await purgeOne(database, targets, id, due, deleteTimeoutMs, signal);
      if (done.purged) {
        batch += 1;
        counts.purged += 1;
        if (done.released) counts.assetsReleased += 1;
      }
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (batch === 0 || ids.length < batchSize) break;
  }
  const [row] = (await database.db.execute(sql`
    SELECT count(*)::int AS n FROM age_verification_requests r
     WHERE ${due} AND ${held}`)) as unknown as { n: number }[];
  counts.held = Number(row?.n ?? 0);
  return counts;
};

export interface AgeCheckIdPartDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  appEnv: string;
  /** Tests only. */
  options?: Pick<AgeCheckIdOptions, 'batchSize' | 'deleteTimeoutMs' | 'onlyRequestIds'>;
}

/**
 * The part `retention.purge` runs (MOD-09's data, P-1053). Without storage settings it is skipped
 * in `local` and fails elsewhere, as the media and privacy-evidence parts.
 */
export const ageCheckIdRetentionPart = (deps: AgeCheckIdPartDeps): RetentionPart => ({
  name: 'age-check-ids',
  // The retention registry rule it enforces (1MM-DB-06 §4 "Age-check ID"; P-1053).
  rules: ['age_check_id'],
  // P-1333: the IDs cleared (`purged`), what the rule's retention means; not `assetsReleased` (the
  // same IDs' assets, soft-deleted) or `held` (kept).
  rowsByRule: rowsByRuleOf({ age_check_id: ['purged'] }),
  owner: 'MOD-09',
  async run(context: JobContext): Promise<RetentionCounts> {
    const storage = deps.storage();
    if (!storage.ok) {
      if (deps.appEnv === 'local') {
        context.logger.warn('retention.purge age-check-ids skipped: not configured', {
          missing: storage.missing,
        });
        return { skipped: 1 };
      }
      throw new Error(
        `retention.purge age-check-ids is not configured: set ${storage.missing.join(', ')}`,
      );
    }
    const counts = await purgeAgeCheckIds(
      context.database,
      { ...storage.targets, evidence: evidenceTargetsOf(storage) },
      {
        ...deps.options,
        ...(context.signal ? { signal: context.signal } : {}),
      },
    );
    return { ...counts };
  },
});
