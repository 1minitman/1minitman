import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { JobContext } from '../platform/job';
import { releaseEvidenceAssets } from './evidence-release';
import {
  deleteFrozenCopies,
  frozenCopyTarget,
  type FrozenCopyDeps,
  type FrozenCopyTarget,
} from './frozen-copies';
import { rowsByRuleOf, type RetentionPart } from './parts';
import { readReportEvidenceMonths, REPORT_EVIDENCE_BATCH } from './report-evidence';

// The appeal-evidence part of `retention.purge` (P-0655; TRX-436; coordinator, 18 Dec 2026).
// 1MM-DB-06's retention table gives `report_evidence` and `appeal_evidence` one row ("12 months
// after resolution … deleted unless on legal hold … retention.purge"), and the `appeal_evidence`
// table comment in 0001 agrees, so this part reads the same key as report evidence:
// `retention.report_evidence_months` (0204: default 12, bounded 1..12).
//
// Due: evidence of an appeal that is over (upheld, overturned or withdrawn) whose `decided_at` is
// older than the months. A withdrawn appeal with no `decided_at` has no resolution time (no path
// withdraws an appeal yet and nothing records when, GAP-MOD09-83), so its evidence is kept, never
// guessed, and counted in `held`. An appeal still open (submitted, in review) is never due.
// Kept, and counted in `held`, while a legal hold covers it (has_legal_hold() counts a hold
// waiting for approval, 0001):
//   * on the appellant (`user`);
//   * on the case of the appealed action (the appeal's `moderation_action_id`, or its
//     restriction's `action_id`): legal holds have no case scope (`user`, `report`, `conversation`,
//     `contact_submission`), so the case is held through the case's subject (`user`) and the
//     reports of that case (`report`: sourced on it, or joined to it through `reports.case_id`).
// Each batch is one transaction: the rows are claimed (`FOR UPDATE SKIP LOCKED`), each row's
// frozen copy is deleted from `originals` with the evidence token (P-1063, migration 0316;
// frozen-copies.ts: a failed delete rolls the batch back), the rows are deleted, then each asset
// none of the remaining
// evidence, age checks or media reports refers to is released for the media part
// (evidence-release.ts; appeal evidence always names an asset, `media_id` NOT NULL, RESTRICT).
// Counts only, never ids; a failure names the key or the step, never a value.

export interface AppealEvidenceCounts {
  /** Evidence rows deleted. */
  evidence: number;
  /** Evidence assets soft-deleted for the media part. */
  assetsReleased: number;
  /** Evidence rows kept: due but held, or of a withdrawn appeal with no decision time. */
  held: number;
}

export interface AppealEvidenceOptions {
  signal?: AbortSignal;
  /** Where the rows' frozen copies are deleted (P-1063); null or absent: rows with one wait. */
  copies?: FrozenCopyTarget | null;
  /** Tests only: rows per transaction. */
  batchSize?: number;
  /** Tests only: consider the evidence of these appeals and no others (the suites share a database). */
  onlyAppealIds?: readonly string[];
}

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

const inScope = (scope: string | null) =>
  sql`(${scope}::uuid[] IS NULL OR a.id = ANY (${scope}::uuid[]))`;

/** Evidence `e` of appeal `a` that is past retention, within the test scope. */
const due = (months: number, scope: string | null) =>
  sql`a.status IN ('upheld', 'overturned', 'withdrawn')
      AND a.decided_at IS NOT NULL
      AND a.decided_at < now() - make_interval(months => ${months}::int)
      AND ${inScope(scope)}`;

/** What keeps due evidence of appeal `a`. */
const kept = sql`(
  has_legal_hold('user', a.user_id)
  OR EXISTS (
    SELECT 1 FROM moderation_actions ma
      JOIN moderation_cases c ON c.id = ma.case_id
     WHERE ma.id = COALESCE(a.moderation_action_id,
                            (SELECT ar.action_id FROM account_restrictions ar
                              WHERE ar.id = a.restriction_id))
       AND ((c.subject_user_id IS NOT NULL AND has_legal_hold('user', c.subject_user_id))
            OR EXISTS (SELECT 1 FROM reports r
                        WHERE ((c.source_table = 'reports' AND c.source_id = r.id)
                               OR r.case_id = c.id)
                          AND has_legal_hold('report', r.id)))))`;

/** Without a store for frozen copies, a row that has one is not due (it waits for storage). */
const copyDue = (copies: FrozenCopyTarget | null) =>
  copies ? sql`true` : sql`e.frozen_key IS NULL`;

/** One batch in one transaction; answers the rows deleted and the assets released. */
const purgeBatch = (
  database: Database,
  months: number,
  scope: string | null,
  size: number,
  copies: FrozenCopyTarget | null,
  signal?: AbortSignal,
) =>
  withWorkerTx(database, async (tx) => {
    const claimed = (await tx.execute(sql`
      SELECT e.id::text AS id, e.frozen_key
        FROM appeal_evidence e JOIN appeals a ON a.id = e.appeal_id
       WHERE ${due(months, scope)} AND ${copyDue(copies)} AND NOT ${kept}
       ORDER BY e.id
       LIMIT ${size}
         FOR UPDATE OF e SKIP LOCKED`)) as unknown as { id: string; frozen_key: string | null }[];
    if (claimed.length === 0) return { evidence: 0, assetsReleased: 0 };
    if (copies) {
      await deleteFrozenCopies(
        copies,
        claimed.map((row) => row.frozen_key),
        signal,
      );
    }
    const gone = (await tx.execute(sql`
      DELETE FROM appeal_evidence
       WHERE id = ANY (${`{${claimed.map((row) => row.id).join(',')}}`}::uuid[])
      RETURNING media_id::text AS media_id`)) as unknown as { media_id: string }[];
    return {
      evidence: gone.length,
      assetsReleased: await releaseEvidenceAssets(
        tx,
        gone.map((row) => row.media_id),
      ),
    };
  });

/** Deletes every due evidence row, batch by batch, until a short batch or the signal aborts. */
export const purgeAppealEvidence = async (
  database: Database,
  {
    signal,
    batchSize = REPORT_EVIDENCE_BATCH,
    onlyAppealIds,
    copies = null,
  }: AppealEvidenceOptions = {},
): Promise<AppealEvidenceCounts> => {
  const months = await readReportEvidenceMonths(database);
  const scope = uuidLiteral(onlyAppealIds);
  const counts: AppealEvidenceCounts = { evidence: 0, assetsReleased: 0, held: 0 };
  for (;;) {
    if (signal?.aborted) break;
    const batch = await purgeBatch(database, months, scope, batchSize, copies, signal);
    counts.evidence += batch.evidence;
    counts.assetsReleased += batch.assetsReleased;
    if (batch.evidence < batchSize) break;
  }
  const [row] = (await database.db.execute(sql`
    SELECT count(*)::int AS n FROM appeal_evidence e JOIN appeals a ON a.id = e.appeal_id
     WHERE (${due(months, scope)} AND ${kept})
        OR (a.status = 'withdrawn' AND a.decided_at IS NULL AND ${inScope(scope)})`)) as unknown as {
    n: number;
  }[];
  counts.held = Number(row?.n ?? 0);
  return counts;
};

/** The part `retention.purge` runs after report evidence (MOD-09's data, P-0655's rule). */
export const appealEvidenceRetentionPart = ({
  storage,
  appEnv,
  ...options
}: Pick<AppealEvidenceOptions, 'batchSize' | 'onlyAppealIds'> &
  FrozenCopyDeps = {}): RetentionPart => ({
  name: 'appeal-evidence',
  // The retention registry rule it enforces (1MM-DB-06 §5; P-0736).
  rules: ['evidence'],
  // P-1333: the evidence rows deleted; not `assetsReleased` (soft-deleted for the media part, which
  // deletes them later) or `held` (kept).
  rowsByRule: rowsByRuleOf({ evidence: ['evidence'] }),
  owner: 'MOD-09',
  async run(context: JobContext) {
    const deps: FrozenCopyDeps = {
      ...(storage ? { storage } : {}),
      ...(appEnv ? { appEnv } : {}),
    };
    // The key first: a bad value fails the part before storage is read.
    await readReportEvidenceMonths(context.database);
    const counts = await purgeAppealEvidence(context.database, {
      ...options,
      copies: frozenCopyTarget(deps, 'appeal-evidence'),
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return { ...counts };
  },
});
