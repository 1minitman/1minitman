import { AUDIT_VERIFY_RANGE_MAX_DAYS, type AuditFilters } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { ListPage, ListQuery } from '../../../platform/pagination/keyset-list';
import type { ExportRow } from './exports';
import type { Caller } from './sign-in-ports';

// The audit log: search, one row, chain status and the export request (MOD-01-API-10,
// rules 39 and 40, [ADM A07]; parameters TRX-117).

const DAY_MS = 86_400_000;

/** `admin.audit_query_max_days` is seeded with min 1 and max 366 (migration 0009). */
const QUERY_DAYS_MIN = 1;
const QUERY_DAYS_MAX = 366;

export interface AuditRange {
  from: Date;
  to: Date;
}

export interface AuditEntryRow {
  id: string;
  /** ISO 8601 with microseconds, so the row can be addressed again exactly. */
  createdAt: string;
  actorKind: 'system' | 'member' | 'admin';
  adminId: string | null;
  adminDisplayName: string | null;
  sessionId: string | null;
  permissionKey: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  reason: string | null;
  approvalId: string | null;
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export interface AuditEntryDetailRow extends AuditEntryRow {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  chainSeq: string | null;
  prevHash: string | null;
  rowHash: string | null;
}

export interface AuditChainRunRow {
  id: string;
  startedAt: Date;
  finishedAt: Date | null;
  rangeFrom: Date;
  rangeTo: Date;
  rowsChecked: number | null;
  result: 'ok' | 'broken' | 'failed' | null;
  firstBadChainSeq: string | null;
  firstBadCreatedAt: Date | null;
  /** The highest `chain_seq` the run checked, as decimal text (TRX-119). */
  lastChainSeq: string | null;
  /** Why a broken run is broken (TRX-119); null unless `result` is `broken`. */
  breakCause: 'chain_mismatch' | 'null_chain_seq' | null;
  /** Rows with no `chain_seq` when the run started; null for runs before migration 0013. */
  nullChainSeqRows: number | null;
  runBy: string | null;
  incidentId: string | null;
}

export interface AuditRowChain {
  status: 'verified' | 'broken' | 'unchecked';
  runId: string | null;
  checkedAt: Date | null;
}

/** The queued export as `POST /audit/exports` answers it. */
export type QueuedExportRow = ExportRow;

export interface ExportAuthority {
  caller: Caller;
  adminId: string;
  sessionId: string;
  reason: string;
}

/** Who asks for a range check (`audit.verify_chain`: no reason, approval or step-up). */
export interface ChainRunAuthority {
  caller: Caller;
  adminId: string;
  sessionId: string;
}

export interface AuditLogRepository {
  /** `admin.audit_query_max_days`, as stored; undefined when the row is missing. */
  queryMaxDays(): Promise<unknown>;
  list(
    query: ListQuery,
    range: AuditRange,
    filters: AuditFilters,
  ): Promise<ListPage & { items: AuditEntryRow[] }>;
  /** `createdAt` exactly as the list sent it (microseconds); `id` as decimal text. */
  entry(createdAt: string, id: string): Promise<AuditEntryDetailRow | null>;
  /** The latest finished nightly run (`run_by` null), by start time (TRX-119). */
  latestNightlyRun(): Promise<AuditChainRunRow | null>;
  /** The latest run by start time: a nightly one (`run_by` null) or a range check. */
  latestRun(kind: 'nightly' | 'range'): Promise<AuditChainRunRow | null>;
  queueExport(
    authority: ExportAuthority,
    request: { range: AuditRange; filters: AuditFilters; format: 'csv' | 'jsonl' },
  ): Promise<QueuedExportRow>;
  /** Files a run of `audit.verify_chain` over `range`; the request's id (TRX-181). */
  queueChainRun(authority: ChainRunAuthority, range: AuditRange): Promise<{ requestId: string }>;
  /** The permission matrix export ([ADM A05], GAP-MOD01-42, TRX-184). */
  queueMatrixExport(
    authority: ExportAuthority,
    request: { format: 'csv' },
  ): Promise<QueuedExportRow>;
}

export interface AuditLog {
  list(
    query: ListQuery & { from: string; to: string } & AuditFilters,
  ): Promise<ListPage & { items: AuditEntryRow[] }>;
  entry(
    createdAt: string,
    id: string,
  ): Promise<(AuditEntryDetailRow & { chain: AuditRowChain }) | null>;
  /** The latest nightly run and, apart from it, the latest range check (TRX-181). */
  chainStatus(): Promise<{ run: AuditChainRunRow | null; rangeRun: AuditChainRunRow | null }>;
  requestExport(
    authority: ExportAuthority,
    request: {
      from: string;
      to: string;
      filters: AuditFilters;
      format: 'csv' | 'jsonl';
    },
  ): Promise<QueuedExportRow>;
  /** "Verify range now" ([ADM A07], TRX-181): at most 7 days, `to` not in the future. */
  requestChainRun(
    authority: ChainRunAuthority,
    request: { from: string; to: string },
    now?: Date,
  ): Promise<{ requestId: string }>;
  /** `POST /matrix/exports`: every permission against every live role, as A05 shows it. */
  requestMatrixExport(
    authority: ExportAuthority,
    request: { format: 'csv' },
  ): Promise<QueuedExportRow>;
}

const outOfRange = (message: string, limit?: number): never => {
  throw new ProblemError('validation', {
    errors: [{ path: 'to', code: 'out_of_range', message }],
    ...(limit === undefined ? {} : { limit }),
  });
};

/** `to` after `from`; equal or reversed is refused on `to`. */
const orderedRange = (from: string, to: string): AuditRange => {
  const range = { from: new Date(from), to: new Date(to) };
  if (range.to.getTime() <= range.from.getTime()) outOfRange('`to` must be after `from`');
  return range;
};

/**
 * Rule 39: the search span, read from `admin.audit_query_max_days`. A missing or invalid value
 * is 503 with no fallback (TRX-117), as for the approval expiry: the cap is the owner's to set.
 */
export const queryMaxDays = (value: unknown): number => {
  const days = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isInteger(days) || days < QUERY_DAYS_MIN || days > QUERY_DAYS_MAX) {
    throw new ProblemError('dependency_unavailable');
  }
  return days;
};

/** One calendar year after `from`, in UTC ([ADM A07] "max 1 year per export"). */
export const oneYearAfter = (from: Date): Date => {
  const end = new Date(from.getTime());
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end;
};

/**
 * Which chain status a row has, from the latest finished nightly run (TRX-117 (5) as amended by
 * TRX-119): `broken` at or past that run's first bad row; else `verified` up to the last
 * `chain_seq` it checked, whatever its result (a failed walk still checked the rows it reached);
 * otherwise `unchecked`. Compared as 64-bit integers, never by time.
 */
export const rowChain = (chainSeq: string | null, run: AuditChainRunRow | null): AuditRowChain => {
  const unchecked: AuditRowChain = { status: 'unchecked', runId: null, checkedAt: null };
  if (!run || run.finishedAt === null || chainSeq === null) return unchecked;
  const seq = BigInt(chainSeq);
  const found = { runId: run.id, checkedAt: run.finishedAt };
  if (
    run.result === 'broken' &&
    run.firstBadChainSeq !== null &&
    BigInt(run.firstBadChainSeq) <= seq
  ) {
    return { status: 'broken', ...found };
  }
  if (run.lastChainSeq !== null && seq <= BigInt(run.lastChainSeq)) {
    return { status: 'verified', ...found };
  }
  return unchecked;
};

export const createAuditLog = ({ repository }: { repository: AuditLogRepository }): AuditLog => ({
  async list({ from, to, ...rest }) {
    const range = orderedRange(from, to);
    const maxDays = queryMaxDays(await repository.queryMaxDays());
    if (range.to.getTime() - range.from.getTime() > maxDays * DAY_MS) {
      outOfRange(`Pick ${maxDays} days or fewer to search`, maxDays);
    }
    const { limit, cursor, sort, ...filters } = rest;
    return repository.list({ limit, sort, ...(cursor ? { cursor } : {}) }, range, filters);
  },

  async entry(createdAt, id) {
    const row = await repository.entry(createdAt, id);
    if (!row) return null;
    return { ...row, chain: rowChain(row.chainSeq, await repository.latestNightlyRun()) };
  },

  async chainStatus() {
    const [run, rangeRun] = await Promise.all([
      repository.latestRun('nightly'),
      repository.latestRun('range'),
    ]);
    return { run, rangeRun };
  },

  async requestExport(authority, { from, to, filters, format }) {
    const range = orderedRange(from, to);
    if (range.to.getTime() > oneYearAfter(range.from).getTime()) {
      outOfRange('Pick one year or less to export');
    }
    return repository.queueExport(authority, { range, filters, format });
  },

  async requestChainRun(authority, { from, to }, now = new Date()) {
    const range = orderedRange(from, to);
    if (range.to.getTime() > now.getTime()) outOfRange('`to` cannot be in the future');
    if (range.to.getTime() - range.from.getTime() > AUDIT_VERIFY_RANGE_MAX_DAYS * DAY_MS) {
      outOfRange(
        `Pick ${AUDIT_VERIFY_RANGE_MAX_DAYS} days or fewer to check`,
        AUDIT_VERIFY_RANGE_MAX_DAYS,
      );
    }
    return repository.queueChainRun(authority, range);
  },

  requestMatrixExport: (authority, request) => repository.queueMatrixExport(authority, request),
});
