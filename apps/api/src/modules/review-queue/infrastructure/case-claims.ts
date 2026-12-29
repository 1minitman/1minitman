import type { KeysetSort, Tx } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { QueueReassigner } from '../../admin-access';
import type { Scope } from '../../admin-access';

// The claim rules of every review queue, on `moderation_cases` (MOD-04-API-05, TRX-206; R16,
// R29). Each runs inside the caller's admin transaction, so the claim, the decision, the ledger
// row and the audit row commit together.

export type CaseRow = {
  id: string;
  kind: string;
  status: 'queued' | 'claimed' | 'awaiting_member' | 'decided' | 'closed';
  priority: number;
  country: string | null;
  sla_due_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  escalated_at: string | null;
};

/**
 * A uuid or plain-word list as one array parameter: drizzle would spread a JS array into a value
 * list, so it travels as an array literal (the elements are ids and enum words, never free text).
 */
export const uuidArray = (values: readonly string[]): SQL =>
  sql`${`{${values.join(',')}}`}::uuid[]`;
export const wordArray = (values: readonly string[]): SQL => {
  if (values.some((value) => !/^[a-z_]+$/.test(value))) throw new Error('not a plain word');
  return sql`${`{${values.join(',')}}`}::text[]`;
};

const CASE_COLUMNS = sql`id, kind::text AS kind, status::text AS status, priority, country,
  to_char(sla_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sla_due_at,
  claimed_by,
  to_char(claimed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS claimed_at,
  to_char(escalated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS escalated_at`;

/**
 * The one queue order of every review queue on `moderation_cases` (OD-27, [ADM A14] rule 13):
 * the most urgent first (higher `priority`, B33), then the earliest SLA, then the id. Escalated
 * cases sit at `CASE_PRIORITY.highest`, so they come out first (TRX-280). Matches
 * `idx_cases_queue`.
 */
export const CASE_QUEUE_ORDER: SQL = sql`priority DESC, sla_due_at ASC, id ASC`;

/** `CASE_QUEUE_ORDER` on a named table, for a query that joins `moderation_cases` to others. */
export const caseQueueOrderOf = (table: string): SQL =>
  sql`${sql.identifier(table)}.priority DESC, ${sql.identifier(table)}.sla_due_at ASC, ${sql.identifier(table)}.id ASC`;

/**
 * `CASE_QUEUE_ORDER` as a keyset sort (P-1211, GAP-MOD04-26): `priority` desc first, then
 * `sla_due_at` asc, then the list's id asc, so a list pages in the order claim-next takes cases
 * and an escalated case (at `CASE_PRIORITY.highest`) heads it. Its cursor carries both keys.
 */
export const caseQueueSort = (columns: {
  priority: AnyPgColumn | SQL;
  slaDueAt: AnyPgColumn | SQL;
}): KeysetSort => ({
  lead: { column: columns.priority, kind: 'integer', direction: 'desc' },
  column: columns.slaDueAt,
  kind: 'timestamp',
  direction: 'asc',
});

/** The open (queued or claimed) cases of one source row, locked for the transaction. */
export const openCasesFor = (
  tx: Tx,
  source: { table: string; id: string; kinds: readonly string[] },
): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    SELECT ${CASE_COLUMNS} FROM moderation_cases
     WHERE source_table = ${source.table} AND source_id = ${source.id}::uuid
       AND kind::text = ANY(${wordArray(source.kinds)})
       AND status IN ('queued', 'claimed')
     ORDER BY kind, id
     FOR UPDATE`);

/** Every case of one source row, newest first (detail reads). */
export const casesFor = (
  tx: Tx,
  source: { table: string; id: string; kinds: readonly string[] },
): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    SELECT ${CASE_COLUMNS} FROM moderation_cases
     WHERE source_table = ${source.table} AND source_id = ${source.id}::uuid
       AND kind::text = ANY(${wordArray(source.kinds)})
     ORDER BY created_at DESC, id`);

/**
 * Claims `ids` for `adminId`: a queued case, the admin's own claim (renewed), or a claim idle
 * past the timeout. Answers the cases now held; a case held by someone else is left out, so the
 * caller compares the counts.
 */
export const claimCases = (
  tx: Tx,
  ids: readonly string[],
  adminId: string,
  timeoutMinutes: number,
): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    UPDATE moderation_cases
       SET status = 'claimed', claimed_by = ${adminId}::uuid, claimed_at = now()
     WHERE id = ANY(${uuidArray(ids)})
       AND (status = 'queued'
            OR (status = 'claimed'
                AND (claimed_by = ${adminId}::uuid OR claimed_by IS NULL
                     OR claimed_at < now() - make_interval(mins => ${timeoutMinutes}))))
    RETURNING ${CASE_COLUMNS}`);

/** Returns the admin's claims among `ids` to the queue. */
export const releaseCases = (tx: Tx, ids: readonly string[], adminId: string): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    UPDATE moderation_cases SET status = 'queued', claimed_by = NULL, claimed_at = NULL
     WHERE id = ANY(${uuidArray(ids)}) AND status = 'claimed' AND claimed_by = ${adminId}::uuid
    RETURNING ${CASE_COLUMNS}`);

/** Closes `ids` with `decision` (`moderation_action_t`). */
export const decideCases = (tx: Tx, ids: readonly string[], decision: string): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    UPDATE moderation_cases
       SET status = 'decided', decided_at = now(), decision = ${decision}::moderation_action_t
     WHERE id = ANY(${uuidArray(ids)}) AND status IN ('queued', 'claimed')
    RETURNING ${CASE_COLUMNS}`);

/**
 * Sends `ids` back to the queue at the highest priority (higher is more urgent, B33), marked
 * escalated, so they come out first in the queue order (TRX-280, amending TRX-206 (4)).
 */
export const escalateCases = (tx: Tx, ids: readonly string[]): Promise<CaseRow[]> =>
  tx.execute<CaseRow>(sql`
    UPDATE moderation_cases
       SET status = 'queued', claimed_by = NULL, claimed_at = NULL,
           priority = ${CASE_PRIORITY.highest},
           escalated_at = now()
     WHERE id = ANY(${uuidArray(ids)}) AND status IN ('queued', 'claimed')
    RETURNING ${CASE_COLUMNS}`);

/**
 * The SQL condition that keeps a list to the admin's scopes (MOD-01 rule 2): `country` and
 * `queue` are the row's columns, `claimedBy` its holder. No scope: nothing.
 */
export const scopeCondition = (
  scopes: readonly Scope[],
  adminId: string,
  columns: { country: SQL; queue: SQL; claimedBy: SQL | null },
): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`${columns.country} = ${scope.value}`);
        break;
      case 'queue':
        if (scope.value) parts.push(sql`${columns.queue} = ${scope.value}`);
        break;
      case 'own':
        if (columns.claimedBy) parts.push(sql`${columns.claimedBy} = ${adminId}::uuid`);
        break;
      case 'city':
        // Cases carry no city: a city-scoped reviewer sees none of them.
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

/**
 * The `moderation_case` reassigner (MOD-01 rule 41, GAP-MOD01-31): a deactivated admin's claims
 * go back to the queue, or to the admin the requester picked.
 */
export const moderationCaseReassigner: QueueReassigner = {
  kind: 'moderation_case',
  async reassign(tx, { adminId, reassignTo }) {
    const rows = reassignTo
      ? await tx.execute<{ id: string }>(sql`
          UPDATE moderation_cases SET claimed_by = ${reassignTo}::uuid, claimed_at = now(),
                 assigned_by = ${adminId}::uuid
           WHERE claimed_by = ${adminId}::uuid AND status = 'claimed' RETURNING id`)
      : await tx.execute<{ id: string }>(sql`
          UPDATE moderation_cases SET status = 'queued', claimed_by = NULL, claimed_at = NULL
           WHERE claimed_by = ${adminId}::uuid AND status = 'claimed' RETURNING id`);
    return rows.length;
  },
};
