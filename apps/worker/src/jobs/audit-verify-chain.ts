import { AuditChainRunParamsSchema } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { z } from 'zod';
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

/** Why a run is broken (TRX-119): a row that fails its link or hash, or rows with no place. */
export type BreakCause = 'chain_mismatch' | 'null_chain_seq';

export interface VerifyOutcome {
  runId: string;
  result: 'ok' | 'broken';
  rowsChecked: number;
  lastChainSeq: string | null;
  firstBad: FirstBad | null;
  /** Rows with no `chain_seq`: the chain trigger always sets one, so each was written around it. */
  nullChainSeqRows: number;
  breakCause: BreakCause | null;
  incidentId: string | null;
}

/** A range check ("Verify range now", TRX-181): the rows written in [from, to), and who asked. */
export interface VerifyRange {
  from: string;
  to: string;
  runBy: string;
}

/**
 * One full walk of the chain, from the lowest `chain_seq` to the highest at the start of the run.
 * Each row must point at the row before it (`prev_hash` equals the previous `row_hash`; the first
 * row has none) and its `row_hash` must equal `admin_audit_row_hash()` recomputed over the row.
 * Rows written during the walk are left to the next run. The walk stops at the first bad row.
 *
 * First the run counts rows with no `chain_seq`. Since migration 0001 the chain trigger gives
 * every row one, so any such row was written with the trigger bypassed: the run ends `broken`
 * with cause `null_chain_seq` and the count, and the walk still runs, so `last_chain_seq` is
 * recorded (coordinator, 8 Dec 2026; TRX-119). A row that fails the walk is cause
 * `chain_mismatch`, which wins when both are found.
 */
export const verifyChain = async (
  database: Database,
  {
    batchSize = CHAIN_BATCH_SIZE,
    signal,
    range,
  }: { batchSize?: number; signal?: AbortSignal; range?: VerifyRange } = {},
): Promise<VerifyOutcome> => {
  const sql = database.sql;
  const walk = range ? await rangeWalk(database, range) : await fullWalk(database);
  const { maxSeq, nullChainSeqRows, runId } = walk;

  let rowsChecked = 0;
  let lastChainSeq: string | null = null;
  let previousHash: string | null = walk.previousHash;
  let firstBad: FirstBad | null = null;
  try {
    while (maxSeq !== null && firstBad === null) {
      if (signal?.aborted)
        throw new Error('audit.verify_chain stopped before the end of the chain');
      const after: string = lastChainSeq ?? walk.afterSeq;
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

  const breakCause: BreakCause | null = firstBad
    ? 'chain_mismatch'
    : nullChainSeqRows > 0
      ? 'null_chain_seq'
      : null;
  if (breakCause === null) {
    await sql`
      UPDATE admin_audit_chain_runs
         SET finished_at = now(), result = 'ok', rows_checked = ${rowsChecked},
             last_chain_seq = ${lastChainSeq}::bigint
       WHERE id = ${runId}`;
    return {
      runId,
      result: 'ok',
      rowsChecked,
      lastChainSeq,
      firstBad,
      nullChainSeqRows,
      breakCause,
      incidentId: null,
    };
  }

  const incidentId = await openIncident(database, firstBad, nullChainSeqRows);
  await sql`
    UPDATE admin_audit_chain_runs
       SET finished_at = now(), result = 'broken', break_cause = ${breakCause},
           rows_checked = ${rowsChecked}, last_chain_seq = ${lastChainSeq}::bigint,
           first_bad_chain_seq = ${firstBad?.chainSeq ?? null}::bigint,
           first_bad_created_at = ${firstBad?.createdAt ?? null}::timestamptz,
           incident_id = ${incidentId}
     WHERE id = ${runId}`;
  if (firstBad) await notifyBroken(database, firstBad.chainSeq, firstBad.chainSeq);
  if (nullChainSeqRows > 0) {
    await notifyBroken(
      database,
      `null_chain_seq:${nullChainSeqRows}`,
      `null chain_seq ${nullChainSeqRows}`,
    );
  }
  return {
    runId,
    result: 'broken',
    rowsChecked,
    lastChainSeq,
    firstBad,
    nullChainSeqRows,
    breakCause,
    incidentId,
  };
};

interface Walk {
  runId: string;
  /** Walk the rows after this `chain_seq` up to `maxSeq`; `maxSeq` null: nothing to walk. */
  afterSeq: string;
  maxSeq: string | null;
  /** The `row_hash` the first walked row must point at (null: it is the first row of all). */
  previousHash: string | null;
  nullChainSeqRows: number;
}

/** The whole chain: every row up to the highest `chain_seq` at the start of the run. */
const fullWalk = async (database: Database): Promise<Walk> => {
  const sql = database.sql;
  const [bounds] = await sql<{ max_seq: string | null; first_at: Date | null }[]>`
    SELECT (SELECT max(chain_seq) FROM admin_audit_log)::text AS max_seq,
           (SELECT min(created_at) FROM admin_audit_log WHERE chain_seq IS NOT NULL) AS first_at`;
  const [nulls] = await sql<{ rows: string }[]>`
    SELECT count(*)::text AS rows FROM admin_audit_log WHERE chain_seq IS NULL`;
  const nullChainSeqRows = Number(nulls?.rows ?? '0');
  // The range is the time the walk covers: the first chained row to the start of the run. An
  // empty log still needs range_to > range_from (CHECK), hence the microsecond.
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO admin_audit_chain_runs (range_from, range_to, null_chain_seq_rows)
    VALUES (least(${bounds?.first_at ?? null}::timestamptz, now() - interval '1 microsecond'),
            now(), ${nullChainSeqRows})
    RETURNING id`;
  return {
    runId: run!.id,
    afterSeq: '-1',
    maxSeq: bounds?.max_seq ?? null,
    previousHash: null,
    nullChainSeqRows,
  };
};

/**
 * The rows written in [from, to) (TRX-181): from the lowest `chain_seq` among them to the
 * highest, so every row in between is walked even if its time is out of order. The first row
 * must point at the row before it, so a range check proves the same links a full walk does. The
 * run is stored with `run_by` and the range (the table's CHECK holds it to 7 days).
 */
const rangeWalk = async (database: Database, range: VerifyRange): Promise<Walk> => {
  const sql = database.sql;
  const [bounds] = await sql<{ min_seq: string | null; max_seq: string | null; nulls: string }[]>`
    SELECT min(chain_seq)::text AS min_seq, max(chain_seq)::text AS max_seq,
           count(*) FILTER (WHERE chain_seq IS NULL)::text AS nulls
      FROM admin_audit_log
     WHERE created_at >= ${range.from}::timestamptz AND created_at < ${range.to}::timestamptz`;
  const minSeq = bounds?.min_seq ?? null;
  const [previous] = minSeq
    ? await sql<{ row_hash: string | null }[]>`
        SELECT encode(row_hash, 'hex') AS row_hash FROM admin_audit_log
         WHERE chain_seq < ${minSeq}::bigint
         ORDER BY chain_seq DESC LIMIT 1`
    : [];
  const nullChainSeqRows = Number(bounds?.nulls ?? '0');
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO admin_audit_chain_runs (range_from, range_to, run_by, null_chain_seq_rows)
    VALUES (${range.from}::timestamptz, ${range.to}::timestamptz, ${range.runBy}::uuid,
            ${nullChainSeqRows})
    RETURNING id`;
  return {
    runId: run!.id,
    afterSeq: minSeq === null ? '-1' : (BigInt(minSeq) - 1n).toString(),
    maxSeq: bounds?.max_seq ?? null,
    previousHash: previous?.row_hash ?? null,
    nullChainSeqRows,
  };
};

/**
 * One security incident per break, deduplicated by cause (TRX-119): per first bad `chain_seq`
 * for `chain_mismatch`, per count for `null_chain_seq`. A later run that finds the same break
 * links the incident an earlier run opened instead of opening another.
 */
const openIncident = async (
  database: Database,
  firstBad: FirstBad | null,
  nullChainSeqRows: number,
): Promise<string> => {
  const sql = database.sql;
  const [known] = firstBad
    ? await sql<{ incident_id: string }[]>`
        SELECT incident_id FROM admin_audit_chain_runs
         WHERE result = 'broken' AND break_cause = 'chain_mismatch'
           AND first_bad_chain_seq = ${firstBad.chainSeq}::bigint AND incident_id IS NOT NULL
         ORDER BY started_at LIMIT 1`
    : await sql<{ incident_id: string }[]>`
        SELECT incident_id FROM admin_audit_chain_runs
         WHERE result = 'broken' AND break_cause = 'null_chain_seq'
           AND null_chain_seq_rows = ${nullChainSeqRows} AND incident_id IS NOT NULL
         ORDER BY started_at LIMIT 1`;
  if (known) return known.incident_id;
  const title = firstBad
    ? `Audit chain broken at chain_seq ${firstBad.chainSeq}`
    : `Audit chain broken: ${nullChainSeqRows} rows with no chain_seq`;
  const summary = [
    firstBad
      ? `audit.verify_chain found the first bad row at chain_seq ${firstBad.chainSeq}, written ${firstBad.createdAt}.`
      : null,
    nullChainSeqRows > 0
      ? `${nullChainSeqRows} audit rows have no chain_seq: they were written with the chain trigger bypassed.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');
  const [incident] = await sql<{ id: string }[]>`
    INSERT INTO security_incidents (title, severity, category, summary)
    VALUES (${title}, 1, 'admin_access_abuse', ${summary})
    RETURNING id`;
  return incident!.id;
};

/**
 * `chain.broken` to every active admin who holds `audit.read` through a live role, priority 1,
 * once per break (the dedupe key: `chain.broken:{chain_seq}` or `chain.broken:null_chain_seq:{n}`).
 * The title is an identifier, as for `job.failed`: the console renders the type.
 */
const notifyBroken = async (database: Database, key: string, title: string): Promise<number> => {
  const rows = await database.sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT u.id, ${CHAIN_BROKEN_TYPE}, 1, ${title}, '/audit',
           ${`${CHAIN_BROKEN_TYPE}:${key}`}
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
 * The payload: nothing (the nightly run, a full walk) or a range and who asked ("Verify range
 * now", TRX-181), as the run-request poller sends it. Anything in between fails at once.
 */
export const VerifyChainPayloadSchema = z.union([
  z.object({}).strict(),
  AuditChainRunParamsSchema.extend({ requested_by: z.uuid() }).strict(),
]);

/**
 * `audit.verify_chain` ([TR §7.1], [TR §11], TRX-119): nightly, a full walk of the audit chain in
 * batches of 5,000, storing one `admin_audit_chain_runs` row with the last `chain_seq` checked.
 * A break records the first bad row, opens (or links) a security incident and raises
 * `chain.broken`; a walk that stops half-way is `failed` and keeps the rows it reached. Schedule:
 * `worker_jobs.cron` (migration 0013). On demand only as a range check of up to 7 days, filed by
 * `POST /audit/chain-runs` (migration 0040, TRX-181).
 *
 * A full walk can pass pg-boss's 15-minute default expiry, so an attempt may run 3 hours (TRX-119
 * (7)). A walk cut short at that point is `failed` with its `last_chain_seq`, and the rows after it
 * stay unchecked until the next night. GAP-MOD01-29 replaces the full walk before it nears that.
 */
export const VERIFY_CHAIN_EXPIRE_SECONDS = 10_800;

export const auditVerifyChain = defineJob({
  name: 'audit.verify_chain',
  payload: VerifyChainPayloadSchema,
  expireInSeconds: VERIFY_CHAIN_EXPIRE_SECONDS,
  async handle(payload, { database, logger, signal }) {
    const range =
      'requested_by' in payload
        ? { from: payload.from, to: payload.to, runBy: payload.requested_by }
        : undefined;
    const outcome = await verifyChain(database, { signal, ...(range ? { range } : {}) });
    logger.info('audit chain verified', {
      runId: outcome.runId,
      range: range ? `${range.from}/${range.to}` : 'full',
      result: outcome.result,
      rowsChecked: outcome.rowsChecked,
      lastChainSeq: outcome.lastChainSeq,
      firstBadChainSeq: outcome.firstBad?.chainSeq ?? null,
      breakCause: outcome.breakCause,
      nullChainSeqRows: outcome.nullChainSeqRows,
    });
  },
});
