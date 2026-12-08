import type { Database } from '@1minitman/db';
import { defineJob } from '../platform/job';

/** Rows read per batch: each batch is one short read, never a long transaction (TRX-119). */
export const CHAIN_BATCH_SIZE = 5000;
export const CHAIN_BROKEN_TYPE = 'chain.broken';
/** Holders of this permission receive `chain.broken` (coordinator, 8 Dec 2026; TRX-119). */
export const CHAIN_BROKEN_PERMISSION = 'audit.read';

interface ChainRow {
  chain_seq: string;
  /** Text with microseconds: a JavaScript Date would drop them. */
  created_at: string;
  prev_hash: string | null;
  row_hash: string | null;
  hash_ok: boolean;
}

interface FirstBad {
  chainSeq: string;
  /** Text with microseconds, as PostgreSQL wrote it. */
  createdAt: string;
}

export interface VerifyOutcome {
  runId: string;
  result: 'ok' | 'broken';
  rowsChecked: number;
  lastChainSeq: string | null;
  firstBad: FirstBad | null;
  incidentId: string | null;
}

/**
 * One full walk of the chain, from the lowest `chain_seq` to the highest at the start of the run.
 * Each row must point at the row before it (`prev_hash` equals the previous `row_hash`; the first
 * row has none) and its `row_hash` must equal `admin_audit_row_hash()` recomputed over the row.
 * Rows written during the walk are left to the next run. The walk stops at the first bad row.
 */
export const verifyChain = async (
  database: Database,
  { batchSize = CHAIN_BATCH_SIZE, signal }: { batchSize?: number; signal?: AbortSignal } = {},
): Promise<VerifyOutcome> => {
  const sql = database.sql;
  const [bounds] = await sql<{ max_seq: string | null; first_at: Date | null }[]>`
    SELECT (SELECT max(chain_seq) FROM admin_audit_log)::text AS max_seq,
           (SELECT min(created_at) FROM admin_audit_log WHERE chain_seq IS NOT NULL) AS first_at`;
  const maxSeq = bounds?.max_seq ?? null;
  // The range is the time the walk covers: the first chained row to the start of the run. An
  // empty log still needs range_to > range_from (CHECK), hence the microsecond.
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO admin_audit_chain_runs (range_from, range_to)
    VALUES (least(${bounds?.first_at ?? null}::timestamptz, now() - interval '1 microsecond'),
            now())
    RETURNING id`;
  const runId = run!.id;

  let rowsChecked = 0;
  let lastChainSeq: string | null = null;
  let previousHash: string | null = null;
  let firstBad: FirstBad | null = null;
  try {
    while (maxSeq !== null && firstBad === null) {
      if (signal?.aborted)
        throw new Error('audit.verify_chain stopped before the end of the chain');
      const after: string = lastChainSeq ?? '-1';
      const rows = await sql<ChainRow[]>`
        SELECT a.chain_seq::text AS chain_seq, a.created_at::text AS created_at,
               encode(a.prev_hash, 'hex') AS prev_hash, encode(a.row_hash, 'hex') AS row_hash,
               coalesce(admin_audit_row_hash(a.prev_hash, to_jsonb(a)) = a.row_hash, false) AS hash_ok
          FROM admin_audit_log a
         WHERE a.chain_seq > ${after}::bigint AND a.chain_seq <= ${maxSeq}::bigint
         ORDER BY a.chain_seq
         LIMIT ${batchSize}`;
      if (rows.length === 0) break;
      for (const row of rows) {
        rowsChecked += 1;
        lastChainSeq = row.chain_seq;
        if (row.prev_hash !== previousHash || !row.hash_ok) {
          firstBad = { chainSeq: row.chain_seq, createdAt: row.created_at };
          break;
        }
        previousHash = row.row_hash;
      }
      await sql`
        UPDATE admin_audit_chain_runs
           SET rows_checked = ${rowsChecked}, last_chain_seq = ${lastChainSeq}::bigint
         WHERE id = ${runId}`;
    }
  } catch (error) {
    await sql`
      UPDATE admin_audit_chain_runs
         SET finished_at = now(), result = 'failed', rows_checked = ${rowsChecked},
             last_chain_seq = ${lastChainSeq}::bigint
       WHERE id = ${runId}`;
    throw error;
  }

  if (firstBad === null) {
    await sql`
      UPDATE admin_audit_chain_runs
         SET finished_at = now(), result = 'ok', rows_checked = ${rowsChecked},
             last_chain_seq = ${lastChainSeq}::bigint
       WHERE id = ${runId}`;
    return { runId, result: 'ok', rowsChecked, lastChainSeq, firstBad, incidentId: null };
  }

  const incidentId = await openIncident(database, firstBad);
  await sql`
    UPDATE admin_audit_chain_runs
       SET finished_at = now(), result = 'broken', rows_checked = ${rowsChecked},
           last_chain_seq = ${lastChainSeq}::bigint,
           first_bad_chain_seq = ${firstBad.chainSeq}::bigint,
           first_bad_created_at = ${firstBad.createdAt}::timestamptz, incident_id = ${incidentId}
     WHERE id = ${runId}`;
  await notifyBroken(database, firstBad.chainSeq);
  return { runId, result: 'broken', rowsChecked, lastChainSeq, firstBad, incidentId };
};

/**
 * One security incident per first bad row: a later run that finds the same break links the
 * incident an earlier run opened instead of opening another (TRX-119).
 */
const openIncident = async (database: Database, firstBad: FirstBad): Promise<string> => {
  const sql = database.sql;
  const [known] = await sql<{ incident_id: string }[]>`
    SELECT incident_id FROM admin_audit_chain_runs
     WHERE result = 'broken' AND first_bad_chain_seq = ${firstBad.chainSeq}::bigint
       AND incident_id IS NOT NULL
     ORDER BY started_at LIMIT 1`;
  if (known) return known.incident_id;
  const [incident] = await sql<{ id: string }[]>`
    INSERT INTO security_incidents (title, severity, category, summary)
    VALUES (${`Audit chain broken at chain_seq ${firstBad.chainSeq}`}, 1, 'admin_access_abuse',
            ${`audit.verify_chain found the first bad row at chain_seq ${firstBad.chainSeq}, written ${firstBad.createdAt}.`})
    RETURNING id`;
  return incident!.id;
};

/**
 * `chain.broken` to every active admin who holds `audit.read` through a live role, priority 1,
 * once per first bad row (the dedupe key). The title is an identifier, as for `job.failed`: the
 * console renders the type.
 */
const notifyBroken = async (database: Database, chainSeq: string): Promise<number> => {
  const rows = await database.sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT u.id, ${CHAIN_BROKEN_TYPE}, 1, ${`chain_seq ${chainSeq}`}, '/audit',
           ${`${CHAIN_BROKEN_TYPE}:${chainSeq}`}
      FROM admin_users u
      JOIN admin_user_roles ur ON ur.admin_id = u.id
                              AND ur.revoked_at IS NULL
                              AND (ur.expires_at IS NULL OR ur.expires_at > now())
      JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
      JOIN admin_role_permissions rp ON rp.role_id = r.id
                                    AND rp.permission_key = ${CHAIN_BROKEN_PERMISSION}
     WHERE u.status = 'active'
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return rows.length;
};

/**
 * `audit.verify_chain` ([TR §7.1], [TR §11], TRX-119): nightly, a full walk of the audit chain in
 * batches of 5,000, storing one `admin_audit_chain_runs` row with the last `chain_seq` checked.
 * A break records the first bad row, opens (or links) a security incident and raises
 * `chain.broken`; a walk that stops half-way is `failed` and keeps the rows it reached. Schedule:
 * `worker_jobs.cron` (migration 0012). Not run on demand (`run_now_allowed` is false).
 *
 * Retry later: a full walk can pass pg-boss's 15-minute default expiry. When the runner offers a
 * per-job `expireInSeconds` (#133), this job takes 10800 (3 h, TRX-119 (7)). Until then a walk cut
 * short is `failed` with its `last_chain_seq`, and the rows after it stay unchecked.
 */
export const auditVerifyChain = defineJob({
  name: 'audit.verify_chain',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await verifyChain(database, { signal });
    logger.info('audit chain verified', {
      runId: outcome.runId,
      result: outcome.result,
      rowsChecked: outcome.rowsChecked,
      lastChainSeq: outcome.lastChainSeq,
      firstBadChainSeq: outcome.firstBad?.chainSeq ?? null,
    });
  },
});
