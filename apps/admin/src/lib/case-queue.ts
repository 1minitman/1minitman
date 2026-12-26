import {
  type CASE_CLAIMED_BY,
  CASE_KINDS,
  CASE_STATUSES,
  REPORT_CONTEXTS,
  type AdminCaseListItemSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// A14's case queue (MOD-09-ADM-01a, P-0788; MOD-09 plan §3.2, rules 13–15): one queue of every
// case kind, highest priority first, then the soonest SLA, as the API orders it. The filters live
// in the URL; the report-only ones (reason, context, a human within the hour) only on the Report
// tab. Overdue is the API's flag, never the browser's clock.

/**
 * A case as the queue lists it: no `subject.country` and no `dispute`, which only the detail
 * carries (P-1043 (TRX-819)). A claim's answer is the full case, a superset of this.
 */
export type AdminCase = z.infer<typeof AdminCaseListItemSchema>;
export type CaseKind = (typeof CASE_KINDS)[number];
export type CaseStatus = (typeof CASE_STATUSES)[number];
export type ClaimedBy = (typeof CASE_CLAIMED_BY)[number];
export type ReportContext = (typeof REPORT_CONTEXTS)[number];

export { CASE_KINDS, CASE_STATUSES, REPORT_CONTEXTS };

/** The API's sorts (rule 13): priority first by default, then the soonest SLA, or the newest. */
export const CASE_SORTS = ['priority:desc', 'sla_due_at:asc', 'created_at:desc'] as const;
export type CaseSort = (typeof CASE_SORTS)[number];

/** The priorities, highest first (1–5; rule 13); their words are `admin.priority.1`–`5` (P-0791). */
export const CASE_PRIORITIES = [5, 4, 3, 2, 1] as const;

export interface CaseSearch {
  kind?: CaseKind;
  status?: CaseStatus;
  priority?: number;
  country?: string;
  /** Absent means `anyone`, the API's default. */
  claimed_by?: Exclude<ClaimedBy, 'anyone'>;
  overdue?: boolean;
  sort?: Exclude<CaseSort, 'priority:desc'>;
  /** Report tab only. */
  reason_key?: string;
  context?: ReportContext;
  human_within_1h?: boolean;
}

const COUNTRY = /^[A-Z]{2}$/;
const REASON_KEY = /^[a-z][a-z0-9_]{1,59}$/;
const bool = (value: unknown): boolean | undefined =>
  value === true || value === 'true'
    ? true
    : value === false || value === 'false'
      ? false
      : undefined;

export const caseSearch = (raw: Record<string, unknown>): CaseSearch => {
  const search: CaseSearch = {};
  if (CASE_KINDS.includes(raw.kind as CaseKind)) search.kind = raw.kind as CaseKind;
  if (CASE_STATUSES.includes(raw.status as CaseStatus)) search.status = raw.status as CaseStatus;
  const priority = Number(raw.priority);
  if (Number.isInteger(priority) && priority >= 1 && priority <= 5) search.priority = priority;
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) search.country = raw.country;
  if (raw.claimed_by === 'me' || raw.claimed_by === 'unclaimed') search.claimed_by = raw.claimed_by;
  const overdue = bool(raw.overdue);
  if (overdue !== undefined) search.overdue = overdue;
  if (raw.sort === 'sla_due_at:asc' || raw.sort === 'created_at:desc') search.sort = raw.sort;
  if (search.kind === 'report') {
    if (typeof raw.reason_key === 'string' && REASON_KEY.test(raw.reason_key)) {
      search.reason_key = raw.reason_key;
    }
    if (REPORT_CONTEXTS.includes(raw.context as ReportContext)) {
      search.context = raw.context as ReportContext;
    }
    const human = bool(raw.human_within_1h);
    if (human !== undefined) search.human_within_1h = human;
  }
  return search;
};

/** The API's query for a page: booleans as `true`/`false`, the cursor when paging. */
export const caseQuery = (search: CaseSearch, cursor?: string) => {
  const query: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined) continue;
    query[key] = typeof value === 'boolean' ? String(value) : value;
  }
  if (cursor) query.cursor = cursor;
  return query;
};

/** Any filter beyond the tab (the empty state then says nothing matches). */
export const isCaseFiltered = (search: CaseSearch) =>
  Object.keys(search).some((key) => key !== 'kind');

/**
 * Where a case stands for this admin: theirs, nobody's, someone else's, or past deciding. A
 * claim idle past `cases.claim_timeout_minutes` may be taken (rule 14), but the console cannot
 * read that clock; the API answers 409 `already_claimed` when it is still live.
 */
export type ClaimState = 'mine' | 'unclaimed' | 'others' | 'done';

export const claimState = (item: AdminCase, me: string | undefined): ClaimState => {
  if (item.status === 'decided' || item.status === 'closed') return 'done';
  if (!item.claimed_by) return 'unclaimed';
  return me !== undefined && item.claimed_by.admin_id === me ? 'mine' : 'others';
};

/** The member a case is about, as the list shows one: the nickname or "erased", and the id's end. */
export const subjectOf = (item: AdminCase) => ({
  label: item.subject.erased ? null : item.subject.nickname,
  erased: item.subject.erased,
  idLast8: item.subject.user_id ? item.subject.user_id.slice(-8) : null,
});

/**
 * Suggested words for a claim or release (a workflow action, not a decision; coordinator, 21 Dec
 * 2026): editable, never sent unless the reviewer keeps or types text. Decisions have none.
 */
export const CLAIM_REASON_SUGGESTIONS = [
  'admin.cases.claim_reason_next',
  'admin.cases.claim_reason_review',
] as const;

/** A claim reason as the API takes it: 5 to 2000 characters after trimming. */
export const claimReasonOk = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length >= 5 && trimmed.length <= 2000;
};
