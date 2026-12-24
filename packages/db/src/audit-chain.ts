import type { Sql } from 'postgres';

/*
 * The admin audit chain's tamper check, read-only (P-0971, TRX-746; coordinator, 24 Dec 2026).
 * One walk shared by the worker's `audit.verify_chain` (MOD-01-WRK-01, TRX-119), which records
 * runs, and the owner's `launch:audit` (MOD-19-QA-06), which writes nothing: two copies of a tamper
 * check would drift. Each row must point at the row before it (`prev_hash` equals the previous
 * `row_hash`; the first row of all has none) and its `row_hash` must equal `admin_audit_row_hash()`
 * recomputed over the row. The walk stops at the first bad row.
 */

/** Rows read per batch: each batch is one short read, never a long transaction (TRX-119). */
export const AUDIT_CHAIN_BATCH_SIZE = 5000;

/** The first row that fails its link or its hash. */
export interface AuditChainBreak {
  chainSeq: string;
  /** Text with microseconds, as PostgreSQL wrote it (a JavaScript Date would drop them). */
  createdAt: string;
}

/** The whole chain as it stands: its highest `chain_seq`, first time, and rows with none. */
export interface AuditChainBounds {
  maxSeq: string | null;
  firstAt: Date | null;
  /** Rows with no `chain_seq`: the chain trigger always sets one, so each was written around it. */
  nullChainSeqRows: number;
}

export interface AuditChainWalkOptions {
  /** Walk the rows after this `chain_seq` (`'-1'`: from the first) up to `maxSeq`. */
  afterSeq: string;
  maxSeq: string | null;
  /** The `row_hash` the first walked row must point at (null: it is the first row of all). */
  previousHash: string | null;
  batchSize?: number;
  signal?: AbortSignal;
  /** The error a stopped walk throws (the caller's own wording). */
  stoppedMessage?: string;
  /** Called after each batch with the progress so far (the worker records it on its run). */
  onBatch?: (progress: { rowsChecked: number; lastChainSeq: string | null }) => Promise<void>;
}

export interface AuditChainWalk {
  rowsChecked: number;
  lastChainSeq: string | null;
  firstBad: AuditChainBreak | null;
}

interface ChainRow {
  chain_seq: string;
  created_at: string;
  prev_hash: string | null;
  row_hash: string | null;
  hash_ok: boolean;
}

/** The whole chain's bounds; reads only. */
export const auditChainBounds = async (sql: Sql): Promise<AuditChainBounds> => {
  const [bounds] = await sql<{ max_seq: string | null; first_at: Date | null }[]>`
    SELECT (SELECT max(chain_seq) FROM admin_audit_log)::text AS max_seq,
           (SELECT min(created_at) FROM admin_audit_log WHERE chain_seq IS NOT NULL) AS first_at`;
  const [nulls] = await sql<{ rows: string }[]>`
    SELECT count(*)::text AS rows FROM admin_audit_log WHERE chain_seq IS NULL`;
  return {
    maxSeq: bounds?.max_seq ?? null,
    firstAt: bounds?.first_at ?? null,
    nullChainSeqRows: Number(nulls?.rows ?? '0'),
  };
};

/** Walks the chain from `afterSeq` to `maxSeq` in batches; reads only (`onBatch` may write). */
export const walkAuditChain = async (
  sql: Sql,
  {
    afterSeq,
    maxSeq,
    previousHash: firstPrevious,
    batchSize = AUDIT_CHAIN_BATCH_SIZE,
    signal,
    stoppedMessage = 'the audit chain walk stopped before the end of the chain',
    onBatch,
  }: AuditChainWalkOptions,
): Promise<AuditChainWalk> => {
  let rowsChecked = 0;
  let lastChainSeq: string | null = null;
  let previousHash = firstPrevious;
  let firstBad: AuditChainBreak | null = null;
  while (maxSeq !== null && firstBad === null) {
    if (signal?.aborted) throw new Error(stoppedMessage);
    const after: string = lastChainSeq ?? afterSeq;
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
    await onBatch?.({ rowsChecked, lastChainSeq });
  }
  return { rowsChecked, lastChainSeq, firstBad };
};
