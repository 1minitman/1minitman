import {
  APPEAL_STATUSES,
  RESTRICTION_KINDS,
  type AdminAppealDetailSchema,
  type AdminAppealEvidenceSchema,
  type AdminAppealSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A16's appeals (MOD-09-ADM-03, P-0793; MOD-09 plan rules 23–25; coordinator, 22 Dec 2026): the
// queue, one appeal by id, claim and decide. Rule 24: the original decider can neither claim nor
// decide (`can_decide` false). Rule 25: overturning lifts the sanction and credits the overlapping
// paid days; overturning a ban goes for the unban approval (202). The member message is fixed by
// the decision (coordinator Q1): there is no catalogue of appeal message keys yet (GAP-MOD09-92).

export type AdminAppeal = z.infer<typeof AdminAppealSchema>;
export type AppealDetail = z.infer<typeof AdminAppealDetailSchema>;
export type AppealEvidence = z.infer<typeof AdminAppealEvidenceSchema>;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];
export type AppealDecision = 'uphold' | 'overturn';

/** What was sanctioned: a restriction kind, or a warning. */
export const SANCTION_KINDS = [...RESTRICTION_KINDS, 'warning'] as const;
export type SanctionKind = (typeof SANCTION_KINDS)[number];

/** The API's sorts besides the default (`sla_due_at:asc`, oldest due first). */
export type AppealSort = 'created_at:desc';

export interface AppealSearch {
  status?: AppealStatus;
  sanction_kind?: SanctionKind;
  country?: string;
  reason_code?: string;
  sort?: AppealSort;
}

const COUNTRY = /^[A-Z]{2}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{1,59}$/;

/** The URL keeps only what the API accepts; the default sort is left out. */
export const appealSearch = (raw: Record<string, unknown>): AppealSearch => {
  const search: AppealSearch = {};
  if (APPEAL_STATUSES.includes(raw.status as AppealStatus)) {
    search.status = raw.status as AppealStatus;
  }
  if (SANCTION_KINDS.includes(raw.sanction_kind as SanctionKind)) {
    search.sanction_kind = raw.sanction_kind as SanctionKind;
  }
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) search.country = raw.country;
  if (typeof raw.reason_code === 'string' && REASON_CODE.test(raw.reason_code)) {
    search.reason_code = raw.reason_code;
  }
  if (raw.sort === 'created_at:desc') search.sort = 'created_at:desc';
  return search;
};

/** The API's query for a page, the cursor when paging. */
export const appealQuery = (search: AppealSearch, cursor?: string) => {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined) query[key] = String(value);
  }
  if (cursor) query.cursor = cursor;
  return query;
};

export const isAppealFiltered = (search: AppealSearch) => Object.keys(search).length > 0;

/** An appeal still waiting for a decision. */
export const isOpen = (appeal: Pick<AdminAppeal, 'status'>) =>
  appeal.status === 'submitted' || appeal.status === 'in_review';

/** The member message a decision sends: fixed by the decision (coordinator Q1, GAP-MOD09-92). */
export const APPEAL_MESSAGE_KEYS: Record<AppealDecision, string> = {
  uphold: 'appeal.upheld',
  overturn: 'appeal.overturned',
};

export const NOTE_MAX = 2000;

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

export const noteOk = (note: string) => {
  const length = note.trim().length;
  return length >= 1 && length <= NOTE_MAX;
};

/** `POST /appeals/{id}/decide`: the decision, its fixed message key, the note and the reason. */
export const decideBody = (decision: AppealDecision, note: string, reason: string) => ({
  decision,
  member_message_key: APPEAL_MESSAGE_KEYS[decision],
  decision_note: note.trim(),
  reason: reason.trim(),
});

/** Who may act on an appeal, and if not, why (the first that applies). */
export type AppealAccess = 'claim' | 'decide' | 'original_decider' | 'decided';

/**
 * The API names no claimer for an appeal (only `claimed_at`), so an appeal in review offers the
 * decision to anyone who may decide it; another admin's claim is refused 409 `already_claimed` and
 * said (the entry notes it). Rule 24 comes first: the original decider does neither.
 */
export const appealAccess = (appeal: Pick<AdminAppeal, 'status' | 'can_decide'>): AppealAccess => {
  if (!isOpen(appeal)) return 'decided';
  if (!appeal.can_decide) return 'original_decider';
  return appeal.status === 'submitted' ? 'claim' : 'decide';
};
