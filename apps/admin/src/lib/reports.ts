import {
  REPORT_CONTEXTS,
  REPORT_STATUSES,
  type AdminReportEvidenceSchema,
  type AdminReportListItemSchema,
  type AdminReportSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A14's reports (MOD-09-ADM-02, P-0791; MOD-09 plan §3.2, rules 16–18): the report list, one
// report by id (showing its reference; coordinator, 21 Dec 2026), triage, resolve and duplicate,
// and the frozen evidence. A triage names the version it read: `If-Match` is the report's
// `updated_at` exactly as the API gives it (the report's ETag), quoted.

export type AdminReport = z.infer<typeof AdminReportSchema>;
/** A list row: no reporter and no `details`, which only the detail shows (P-1042 (TRX-818)). */
export type AdminReportListItem = z.infer<typeof AdminReportListItemSchema>;
export type ReportEvidence = z.infer<typeof AdminReportEvidenceSchema>;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export type ReportContext = (typeof REPORT_CONTEXTS)[number];

/** The API's sorts: newest first by default, the soonest SLA, or the highest severity. */
export const REPORT_SORTS = ['created_at:desc', 'sla_due_at:asc', 'severity:desc'] as const;
export type ReportSort = (typeof REPORT_SORTS)[number];

/** A report no longer open to triage, resolve or duplicate (409 `illegal_state`). */
export const RESOLVED_STATUSES: ReadonlySet<ReportStatus> = new Set([
  'actioned',
  'dismissed',
  'duplicate',
]);

export interface ReportSearch {
  public_ref?: string;
  status?: ReportStatus;
  reason_key?: string;
  context?: ReportContext;
  severity?: number;
  country?: string;
  overdue?: boolean;
  sort?: Exclude<ReportSort, 'created_at:desc'>;
}

const PUBLIC_REF = /^R-[1-9][0-9]{0,18}$/;
const REASON_KEY = /^[a-z_]{2,40}$/;
const COUNTRY = /^[A-Z]{2}$/;
const bool = (value: unknown): boolean | undefined =>
  value === true || value === 'true'
    ? true
    : value === false || value === 'false'
      ? false
      : undefined;

/** A reference as typed: "r-1042", " R-1042 " and "1042" all mean R-1042. */
export const normaliseRef = (raw: string): string | undefined => {
  const text = raw.trim().toUpperCase();
  const ref = /^[0-9]+$/.test(text) ? `R-${text}` : text;
  return PUBLIC_REF.test(ref) ? ref : undefined;
};

export const reportSearch = (raw: Record<string, unknown>): ReportSearch => {
  const search: ReportSearch = {};
  if (typeof raw.public_ref === 'string') {
    const ref = normaliseRef(raw.public_ref);
    if (ref) search.public_ref = ref;
  }
  if (REPORT_STATUSES.includes(raw.status as ReportStatus)) {
    search.status = raw.status as ReportStatus;
  }
  if (typeof raw.reason_key === 'string' && REASON_KEY.test(raw.reason_key)) {
    search.reason_key = raw.reason_key;
  }
  if (REPORT_CONTEXTS.includes(raw.context as ReportContext)) {
    search.context = raw.context as ReportContext;
  }
  const severity = Number(raw.severity);
  if (Number.isInteger(severity) && severity >= 1 && severity <= 5) search.severity = severity;
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) search.country = raw.country;
  const overdue = bool(raw.overdue);
  if (overdue !== undefined) search.overdue = overdue;
  if (raw.sort === 'sla_due_at:asc' || raw.sort === 'severity:desc') search.sort = raw.sort;
  return search;
};

/** The API's query for a page: booleans as `true`/`false`, the cursor when paging. */
export const reportQuery = (search: ReportSearch, cursor?: string) => {
  const query: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined) continue;
    query[key] = typeof value === 'boolean' ? String(value) : value;
  }
  if (cursor) query.cursor = cursor;
  return query;
};

export const isReportFiltered = (search: ReportSearch) => Object.keys(search).length > 0;

/** `If-Match` for a triage: the report's `updated_at` as the API gave it, quoted. */
export const reportEtag = (report: Pick<AdminReport, 'updated_at'>) => `"${report.updated_at}"`;

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

export interface TriageDraft {
  severity: number;
  status: 'triaged' | 'in_review' | '';
  priority: number | '';
}

/** `PATCH /reports/{id}`: only what changed; null when nothing did. */
export const triageBody = (report: AdminReport, draft: TriageDraft, reason: string) => {
  const body: Record<string, unknown> = {};
  if (draft.severity !== report.severity) body.severity = draft.severity;
  if (draft.status !== '' && draft.status !== report.status) body.status = draft.status;
  if (draft.priority !== '') body.priority = draft.priority;
  if (Object.keys(body).length === 0) return null;
  return { ...body, reason: reason.trim() };
};

/** The member a report is about or by, as the list shows one. */
export const memberLabel = (
  member: AdminReport['reported'],
  erasedLabel: string,
  unknownLabel: string,
) => {
  if (!member) return unknownLabel;
  if (member.erased) return erasedLabel;
  return member.nickname ?? unknownLabel;
};

/**
 * Call metadata as the contract documents it: a call that rang and was not answered, or with no
 * end recorded, has duration 0, so the duration is read only when both are true.
 */
export const callSummary = (
  call: NonNullable<ReportEvidence['items'][number]['call']>,
): { kind: 'unanswered' | 'no_end' | 'duration'; seconds: number } => {
  if (!call.answered) return { kind: 'unanswered', seconds: 0 };
  if (!call.ended) return { kind: 'no_end', seconds: 0 };
  return { kind: 'duration', seconds: call.duration_seconds };
};

/** A signed media link past its expiry: the evidence must be opened again (a new audited read). */
export const mediaExpired = (
  media: NonNullable<ReportEvidence['items'][number]['media']>,
  now: number,
) =>
  media.url === null || (media.url_expires_at !== null && Date.parse(media.url_expires_at) <= now);
