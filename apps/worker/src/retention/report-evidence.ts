import { withWorkerTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { JobContext } from '../platform/job';
import { releaseEvidenceAssets } from './evidence-release';
import {
  deleteFrozenCopies,
  frozenCopyTarget,
  type FrozenCopyDeps,
  type FrozenCopyTarget,
} from './frozen-copies';
import { rowsByRuleOf, type RetentionPart } from './parts';

// The report-evidence part of `retention.purge` (MOD-16-WRK-03, P-0652; TRX-433; coordinator,
// 16 Dec 2026). 1MM-DB-06's retention table: `report_evidence` is kept "12 months after
// resolution", then "deleted unless on legal hold" by `retention.purge`; the `reports` table
// comment (migration 0001): "Retention: 12 months after resolution (evidence) unless legal hold".
// The months are `retention.report_evidence_months` (migration 0204: default 12, bounded 1..12; an
// admin may shorten the retention, never extend it). MOD-16 plan §8 row 10 (every registry row
// tested with an expired and a live row) and §11 (counts per rule in the job output).
//
// Due: evidence whose report has `resolved_at` set and older than the months. Kept, and counted
// in `held`, while any of these holds (has_legal_hold() counts a hold waiting for approval, 0001):
//   * a legal hold on the report, on its reported member or its reporter, or on the evidence's
//     conversation;
//   * a moderation case of the report that is not over: the case sourced on it
//     (`source_table = 'reports'`, the API's report-store.ts) or the one it joined
//     (`reports.case_id`, GAP-MOD09-37), in any status but `decided` or `closed` (case_status_t;
//     the API's open set is queued, claimed, awaiting_member);
//   * an appeal of an action taken on such a case that is not decided or withdrawn: the appeal's
//     `moderation_action_id`, or its restriction's `action_id`, names a `moderation_actions` row
//     whose `case_id` is the report's case, and its status is not `upheld`, `overturned` or
//     `withdrawn` (appeal_status_t; the API's open set is submitted, in_review).
// Each batch is one transaction: the rows are claimed (`FOR UPDATE SKIP LOCKED`: since P-1063
// app_worker may update the frozen-copy columns, which is what the claim needs; two overlapping
// runs take different rows, and the asset release re-checks every reference), each row's frozen
// copy is deleted from `originals` with the evidence token (P-1063, migration 0316; frozen-copies.ts:
// a failed delete rolls the batch back, so the rows and their copies stay), then the rows,
// and, in the same transaction, each screenshot's asset (media kind `evidence`) that nothing else
// refers to any more is soft-deleted (status `deleted`, as the media part's abandoned uploads;
// `deleted_at` and `purge_after` now), so the media part deletes its objects and then the row on a
// later run. A failure names the key or the step, never a value or personal data. No other asset is touched: a `media` snapshot points at a
// member's own live photo. Idempotent: a second run finds nothing due. Counts only, never ids.

export const REPORT_EVIDENCE_MONTHS_KEY = 'retention.report_evidence_months';
export const REPORT_EVIDENCE_MONTHS_MIN = 1;
/** Extending past 12 months is a legal decision (GAP-MOD16-47). */
export const REPORT_EVIDENCE_MONTHS_MAX = 12;
/** Evidence rows deleted per transaction. */
export const REPORT_EVIDENCE_BATCH = 500;

/**
 * The months from `remote_config`. A missing key, a key not set (JSON null) or a value outside
 * 1..12 fails the part: retention is never guessed, and a bad edit never deletes fresher evidence.
 */
export const parseReportEvidenceMonths = (value: unknown): number => {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= REPORT_EVIDENCE_MONTHS_MIN &&
    value <= REPORT_EVIDENCE_MONTHS_MAX
  ) {
    return value;
  }
  throw new Error(`${REPORT_EVIDENCE_MONTHS_KEY} must be a whole number of months from 1 to 12`);
};

export const readReportEvidenceMonths = async (database: Database): Promise<number> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${REPORT_EVIDENCE_MONTHS_KEY}`;
  if (!row) throw new Error(`${REPORT_EVIDENCE_MONTHS_KEY} is missing`);
  return parseReportEvidenceMonths(row.value);
};

export interface ReportEvidenceCounts {
  /** Evidence rows deleted. */
  evidence: number;
  /** Screenshot assets soft-deleted for the media part. */
  assetsReleased: number;
  /** Evidence rows due but kept by a hold, an open case or an open appeal. */
  held: number;
}

export interface ReportEvidenceOptions {
  signal?: AbortSignal;
  /** Where the rows' frozen copies are deleted (P-1063); null or absent: rows with one wait. */
  copies?: FrozenCopyTarget | null;
  /** Tests only: rows per transaction. */
  batchSize?: number;
  /** Tests only: consider the evidence of these reports and no others (the suites share a database). */
  onlyReportIds?: readonly string[];
}

/** The cases of report `r`: the one sourced on it and the one it joined. */
const ofReport = (c: SQL) =>
  sql`((${c}.source_table = 'reports' AND ${c}.source_id = r.id) OR ${c}.id = r.case_id)`;

/** Evidence `e` of report `r` that is past retention, within the test scope. */
const due = (months: number, scope: string | null) =>
  sql`r.resolved_at IS NOT NULL
      AND r.resolved_at < now() - make_interval(months => ${months}::int)
      AND (${scope}::uuid[] IS NULL OR r.id = ANY (${scope}::uuid[]))`;

/** What keeps due evidence `e` of report `r`. */
const kept = sql`(
  has_legal_hold('report', r.id)
  OR (r.reported_user_id IS NOT NULL AND has_legal_hold('user', r.reported_user_id))
  OR (r.reporter_id IS NOT NULL AND has_legal_hold('user', r.reporter_id))
  OR (e.conversation_id IS NOT NULL AND has_legal_hold('conversation', e.conversation_id))
  OR EXISTS (SELECT 1 FROM moderation_cases c
              WHERE ${ofReport(sql`c`)} AND c.status NOT IN ('decided', 'closed'))
  OR EXISTS (SELECT 1 FROM appeals a
               LEFT JOIN account_restrictions ar ON ar.id = a.restriction_id
               JOIN moderation_actions ma ON ma.id = COALESCE(a.moderation_action_id, ar.action_id)
               JOIN moderation_cases c ON c.id = ma.case_id
              WHERE ${ofReport(sql`c`)}
                AND a.status NOT IN ('upheld', 'overturned', 'withdrawn')))`;

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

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
        FROM report_evidence e JOIN reports r ON r.id = e.report_id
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
      DELETE FROM report_evidence
       WHERE id = ANY (${`{${claimed.map((row) => row.id).join(',')}}`}::uuid[])
      RETURNING kind, media_id::text AS media_id`)) as unknown as {
      kind: string;
      media_id: string | null;
    }[];
    const screenshots = [
      ...new Set(
        gone.flatMap((row) => (row.kind === 'screenshot' && row.media_id ? [row.media_id] : [])),
      ),
    ];
    // After the delete, so this batch's own rows no longer count as references (evidence-release.ts).
    return { evidence: gone.length, assetsReleased: await releaseEvidenceAssets(tx, screenshots) };
  });

/** Deletes every due evidence row, batch by batch, until a short batch or the signal aborts. */
export const purgeReportEvidence = async (
  database: Database,
  {
    signal,
    batchSize = REPORT_EVIDENCE_BATCH,
    onlyReportIds,
    copies = null,
  }: ReportEvidenceOptions = {},
): Promise<ReportEvidenceCounts> => {
  const months = await readReportEvidenceMonths(database);
  const scope = uuidLiteral(onlyReportIds);
  const counts: ReportEvidenceCounts = { evidence: 0, assetsReleased: 0, held: 0 };
  for (;;) {
    if (signal?.aborted) break;
    const batch = await purgeBatch(database, months, scope, batchSize, copies, signal);
    counts.evidence += batch.evidence;
    counts.assetsReleased += batch.assetsReleased;
    if (batch.evidence < batchSize) break;
  }
  const [row] = (await database.db.execute(sql`
    SELECT count(*)::int AS n FROM report_evidence e JOIN reports r ON r.id = e.report_id
     WHERE ${due(months, scope)} AND ${kept}`)) as unknown as { n: number }[];
  counts.held = Number(row?.n ?? 0);
  return counts;
};

/** The part `retention.purge` runs after the media part (MOD-09's data, MOD-16-WRK-03's rule). */
export const reportEvidenceRetentionPart = ({
  storage,
  appEnv,
  ...options
}: Pick<ReportEvidenceOptions, 'batchSize' | 'onlyReportIds'> &
  FrozenCopyDeps = {}): RetentionPart => ({
  name: 'report-evidence',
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
    const counts = await purgeReportEvidence(context.database, {
      ...options,
      copies: frozenCopyTarget(deps, 'report-evidence'),
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return { ...counts };
  },
});
