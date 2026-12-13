import type { Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { CaseRow } from '../../review-queue';
import { wordArray } from '../../review-queue/infrastructure/case-claims';
import type { CaseActor } from '../application/ports';
import { caseVisible, SAFETY_CASE_KINDS } from '../domain/cases';

// A14 cases in PostgreSQL (MOD-09-API-06, P-0487; TRX-279). The claim, release, decide and
// escalate statements are the shared review queue's; this file adds A14's reads and its scope
// rule (rule 15).

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** One A14 case, locked when `lock`, as the shared `CaseRow`. */
export const caseRow = async (
  tx: Tx,
  caseId: string,
  lock: boolean,
): Promise<CaseRow | undefined> => {
  const [row] = await tx.execute<CaseRow>(sql`
    SELECT id, kind::text AS kind, status::text AS status, priority, country::text AS country,
           ${iso(sql`sla_due_at`)} AS sla_due_at, claimed_by, ${iso(sql`claimed_at`)} AS claimed_at,
           ${iso(sql`escalated_at`)} AS escalated_at
      FROM moderation_cases
     WHERE id = ${caseId}::uuid
       AND kind::text = ANY(${wordArray(SAFETY_CASE_KINDS)})
     ${lock ? sql`FOR UPDATE` : sql``}`);
  return row;
};

/**
 * The case if it is an A14 case the actor may see (rule 15), else 404: another kind, another
 * country or queue, or another reviewer's claim seen through a queue scope. `lock` takes the row
 * for the transaction (writes). P-0490's watch, age-check and QA routes use this too, so the
 * module keeps one scope rule.
 */
export const caseInScope = async (
  tx: Tx,
  actor: CaseActor,
  caseId: string,
  options: { lock?: boolean } = {},
): Promise<CaseRow> => {
  const row = await caseRow(tx, caseId, options.lock ?? false);
  if (
    !row ||
    !caseVisible(
      actor.scopes,
      { kind: row.kind, status: row.status, country: row.country, claimedBy: row.claimed_by },
      actor.adminId,
    )
  ) {
    throw new ProblemError('not_found');
  }
  return row;
};
