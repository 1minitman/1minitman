import { withWorkerTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import {
  bounded,
  EVIDENCE_DELETE_TIMEOUT_MS,
  EVIDENCE_PURGE_DAYS_KEY,
  parseEvidencePurgeDays,
} from '../jobs/evidence-purge';
import {
  deleteEvidenceObject,
  evidenceTargetsOf,
  type EvidenceTargets,
  type MediaStorage,
} from '../media/settings';
import type { JobContext } from '../platform/job';
import { rowsByRuleOf, type RetentionCounts, type RetentionPart } from './parts';

// The privacy-evidence part of `retention.purge` (P-0759; TRX-536; GAP-MOD16-58, GAP-MOD16-60;
// migration 0222). A privacy request's evidence files are deleted, file first, and the row kept as
// `deleted` with no hash, so the request's list and the audit rows keep their ids:
//   * closed: every file of a request completed, rejected or withdrawn whose `completed_at` (every
//     closing sets it) is older than `privacy.evidence_retention_days` (0222: 90, proposed,
//     GAP-MOD16-60), listed on the request or not;
//   * unattached: a file of a request still open that is not on its `evidence_media_ids`, older
//     than `media.evidence_unattached_days` (0114, as member evidence; not set means none is due).
// Kept, and counted in `held`, while a legal hold covers the request (has_legal_hold() counts a
// hold waiting for approval, 0001): on its member (`user`), or on the contact submission it came
// from (`contact_submission`, 0164). Legal holds have no privacy-request scope.
// One file per transaction: the row is claimed (`FOR UPDATE SKIP LOCKED`) and still due, its
// objects are deleted from `quarantine` and `originals` (a missing object counts as deleted; each
// call bounded, as media.evidence_purge's), then the row is flipped. A storage failure rolls the
// claim back, so the row and its file stay for the next run, and fails the part. Counts only.

export const PRIVACY_EVIDENCE_RETENTION_KEY = 'privacy.evidence_retention_days';
export const PRIVACY_EVIDENCE_RETENTION_FALLBACK = 90;
export const PRIVACY_EVIDENCE_RETENTION_MIN = 1;
export const PRIVACY_EVIDENCE_RETENTION_MAX = 3650;
/** Rows claimed per query; the part loops until none is left. */
export const PRIVACY_EVIDENCE_BATCH = 100;

/** The request statuses that close a request (`withdrawn` from 0220; harmless before it). */
const CLOSED = sql`('completed', 'rejected', 'withdrawn')`;

/**
 * The days from `remote_config`: the seeded 90 when the key is missing or not a number, a whole
 * number clamped to 1..3650 (the key's bounds) otherwise.
 */
export const parsePrivacyEvidenceRetentionDays = (value: unknown): number => {
  const days = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(days)) return PRIVACY_EVIDENCE_RETENTION_FALLBACK;
  return Math.min(
    PRIVACY_EVIDENCE_RETENTION_MAX,
    Math.max(PRIVACY_EVIDENCE_RETENTION_MIN, Math.trunc(days)),
  );
};

const readValue = async (database: Database, key: string): Promise<unknown> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${key}`;
  return row?.value ?? null;
};

export interface PrivacyEvidenceCounts {
  /** Files of closed requests deleted. */
  closed: number;
  /** Unattached files of open requests deleted. */
  unattached: number;
  /** Files due but kept by a legal hold. */
  held: number;
}

export interface PrivacyEvidenceOptions {
  signal?: AbortSignal;
  /** Tests only: rows per query. */
  batchSize?: number;
  /** Tests only: the bound on one storage delete. */
  deleteTimeoutMs?: number;
  /** Tests only: consider the evidence of these requests and no others (the suites share a database). */
  onlyRequestIds?: readonly string[];
}

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

/** Evidence `e` of request `r` that is past retention, within the test scope. */
const dueOf = (days: number, unattachedDays: number | null, scope: string | null) => {
  const closed = sql`(r.status IN ${CLOSED} AND r.completed_at IS NOT NULL
                      AND r.completed_at < now() - make_interval(days => ${days}::int))`;
  const unattached = sql`(${unattachedDays}::int IS NOT NULL AND r.status NOT IN ${CLOSED}
                          AND NOT (e.id = ANY (r.evidence_media_ids))
                          AND e.created_at < now() - make_interval(days => ${unattachedDays}::int))`;
  return {
    closed,
    // A file `privacy_evidence.process` may be working on is never due: deleting it mid-job could
    // leave the clean copy it then writes with no row to purge it. It is due on the run after.
    due: sql`e.status NOT IN ('deleted', 'processing') AND (${closed} OR ${unattached})
             AND (${scope}::uuid[] IS NULL OR r.id = ANY (${scope}::uuid[]))`,
  };
};

/** What keeps due evidence of request `r`. */
const held = sql`((r.user_id IS NOT NULL AND has_legal_hold('user', r.user_id))
  OR (r.contact_submission_id IS NOT NULL
      AND has_legal_hold('contact_submission', r.contact_submission_id)))`;

/** One file in its own transaction; answers which rule deleted it, or null. */
const purgeOne = (
  database: Database,
  targets: EvidenceTargets,
  id: string,
  rule: { closed: SQL; due: SQL },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<'closed' | 'unattached' | null> =>
  withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT e.storage_key, ${rule.closed} AS closed
        FROM privacy_evidence e JOIN privacy_requests r ON r.id = e.request_id
       WHERE e.id = ${id}::uuid AND ${rule.due} AND NOT ${held}
       FOR UPDATE OF e SKIP LOCKED`)) as unknown as { storage_key: string; closed: boolean }[];
    if (!row) return null;
    // P-1258 (TRX-1032): with the evidence token and in the evidence bucket when they are set,
    // and from the media `originals` too while a copy from before may remain there.
    for (const bucket of ['quarantine', 'originals'] as const) {
      await bounded(
        (bound) => deleteEvidenceObject(targets, bucket, row.storage_key, { signal: bound }),
        timeoutMs,
        signal,
      );
    }
    await tx.execute(sql`
      UPDATE privacy_evidence
         SET status = 'deleted', deleted_at = now(), sha256 = NULL
       WHERE id = ${id}::uuid`);
    return row.closed ? 'closed' : 'unattached';
  });

/** Deletes every due file, batch by batch, until a batch deletes nothing or the signal aborts. */
export const purgePrivacyEvidence = async (
  database: Database,
  targets: EvidenceTargets,
  {
    signal,
    batchSize = PRIVACY_EVIDENCE_BATCH,
    deleteTimeoutMs = EVIDENCE_DELETE_TIMEOUT_MS,
    onlyRequestIds,
  }: PrivacyEvidenceOptions = {},
): Promise<PrivacyEvidenceCounts> => {
  const days = parsePrivacyEvidenceRetentionDays(
    await readValue(database, PRIVACY_EVIDENCE_RETENTION_KEY),
  );
  const unattachedDays = parseEvidencePurgeDays(await readValue(database, EVIDENCE_PURGE_DAYS_KEY));
  const rule = dueOf(days, unattachedDays, uuidLiteral(onlyRequestIds));
  const counts: PrivacyEvidenceCounts = { closed: 0, unattached: 0, held: 0 };
  for (;;) {
    if (signal?.aborted) break;
    const ids = (await database.db.execute(sql`
      SELECT e.id::text AS id
        FROM privacy_evidence e JOIN privacy_requests r ON r.id = e.request_id
       WHERE ${rule.due} AND NOT ${held}
       ORDER BY e.created_at, e.id LIMIT ${batchSize}`)) as unknown as { id: string }[];
    if (ids.length === 0) break;
    let batch = 0;
    for (const { id } of ids) {
      if (signal?.aborted) break;
      const done = await purgeOne(database, targets, id, rule, deleteTimeoutMs, signal);
      if (done) {
        counts[done] += 1;
        batch += 1;
      }
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (batch === 0 || ids.length < batchSize) break;
  }
  const [row] = (await database.db.execute(sql`
    SELECT count(*)::int AS n
      FROM privacy_evidence e JOIN privacy_requests r ON r.id = e.request_id
     WHERE ${rule.due} AND ${held}`)) as unknown as { n: number }[];
  counts.held = Number(row?.n ?? 0);
  return counts;
};

export interface PrivacyEvidencePartDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  appEnv: string;
  /** Tests only. */
  options?: Pick<PrivacyEvidenceOptions, 'batchSize' | 'deleteTimeoutMs' | 'onlyRequestIds'>;
}

/**
 * The part `retention.purge` runs (MOD-16's data, P-0759). Without storage settings it is skipped
 * in `local` and fails elsewhere, as the media part.
 */
export const privacyEvidenceRetentionPart = (deps: PrivacyEvidencePartDeps): RetentionPart => ({
  name: 'privacy-evidence',
  // The retention registry rule it enforces (P-0759; not a 1MM-DB-06 §5 row).
  rules: ['privacy_evidence'],
  // P-1333: files deleted (rows kept as deleted), of closed requests and unattached; not `held`.
  rowsByRule: rowsByRuleOf({ privacy_evidence: ['closed', 'unattached'] }),
  owner: 'MOD-16',
  async run(context: JobContext): Promise<RetentionCounts> {
    const storage = deps.storage();
    if (!storage.ok) {
      if (deps.appEnv === 'local') {
        context.logger.warn('retention.purge privacy-evidence skipped: not configured', {
          missing: storage.missing,
        });
        return { skipped: 1 };
      }
      throw new Error(
        `retention.purge privacy-evidence is not configured: set ${storage.missing.join(', ')}`,
      );
    }
    const counts = await purgePrivacyEvidence(context.database, evidenceTargetsOf(storage), {
      ...deps.options,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return { ...counts };
  },
});
