import {
  type AdminCaseDetailSchema,
  type AdminCaseReasonSchema,
  type CASE_DECISIONS,
  RESTRICTION_SCOPES,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A14's decide panel (MOD-09-ADM-01b, P-0789; MOD-09 plan §3.2, rules 15, 18, 20, 26): the
// decision, a reason code from `GET /cases/reasons` (P-0807) and only the decisions the server
// accepts with it, the member's message (the reason's own), the length and scope of a restriction
// or suspension, a note, and the reviewer's own reason: typed, never prefilled (coordinator,
// 21 Dec 2026). The ladder's suggestion is known only when decide refuses a decision off it
// (422 on `off_ladder_reason`, GAP-MOD09-89); the panel then asks why and sends again.

export type AdminCaseDetail = z.infer<typeof AdminCaseDetailSchema>;
export type CaseReason = z.infer<typeof AdminCaseReasonSchema>;
export type CaseDecision = (typeof CASE_DECISIONS)[number];
export type RestrictionScope = (typeof RESTRICTION_SCOPES)[number];

/** The decisions that act on the member: each sends the reason's member message (rule 15). */
export const MEMBER_DECISIONS: ReadonlySet<CaseDecision> = new Set([
  'warn',
  'restrict',
  'suspend',
  'ban',
]);
/** A ban goes to a second admin (rule 20): 202, the case stays claimed. */
export const APPROVAL_DECISIONS: ReadonlySet<CaseDecision> = new Set(['ban']);
/** The decisions with a length (hours); left empty, open-ended where the sanction allows it. */
export const TIMED_DECISIONS: ReadonlySet<CaseDecision> = new Set(['restrict', 'suspend']);
export const MAX_DURATION_HOURS = 87_600;
export const NOTE_MAX = 2000;
export const OFF_LADDER_MAX = 2000;

export interface DecideDraft {
  decision: CaseDecision | '';
  reasonCode: string;
  /** Whole hours as typed; empty: open-ended. */
  durationHours: string;
  /** Restrict only; empty: every scope (the API's default). */
  scope: RestrictionScope[];
  note: string;
  /** Asked for only after decide says the decision leaves the ladder. */
  offLadderReason: string;
  needsOffLadder: boolean;
}

export const emptyDraft = (): DecideDraft => ({
  decision: '',
  reasonCode: '',
  durationHours: '',
  scope: [],
  note: '',
  offLadderReason: '',
  needsOffLadder: false,
});

/** The reasons a decision may give: those whose `allowed_actions` include it. */
export const reasonsFor = (reasons: readonly CaseReason[], decision: CaseDecision | '') =>
  decision === '' ? [] : reasons.filter((reason) => reason.allowed_actions.includes(decision));

/** Every decision at least one reason allows, in the API's order. */
export const offeredDecisions = (
  reasons: readonly CaseReason[],
  order: readonly CaseDecision[],
): CaseDecision[] =>
  order.filter((decision) => reasons.some((reason) => reason.allowed_actions.includes(decision)));

export type DraftProblem =
  'decision' | 'reason_code' | 'no_member_message' | 'duration' | 'note' | 'off_ladder';

/** What still stops the draft being sent; empty when it can go. */
export const draftProblems = (
  draft: DecideDraft,
  reasons: readonly CaseReason[],
): DraftProblem[] => {
  const problems: DraftProblem[] = [];
  if (draft.decision === '') return ['decision'];
  const reason = reasonsFor(reasons, draft.decision).find((r) => r.code === draft.reasonCode);
  if (!reason) problems.push('reason_code');
  else if (MEMBER_DECISIONS.has(draft.decision) && !reason.member_message_key) {
    problems.push('no_member_message');
  }
  if (TIMED_DECISIONS.has(draft.decision) && draft.durationHours.trim() !== '') {
    const hours = draft.durationHours.trim();
    if (!/^[0-9]{1,5}$/.test(hours) || Number(hours) < 1 || Number(hours) > MAX_DURATION_HOURS) {
      problems.push('duration');
    }
  }
  if (draft.note.length > NOTE_MAX) problems.push('note');
  if (draft.needsOffLadder) {
    const why = draft.offLadderReason.trim();
    if (why.length === 0 || why.length > OFF_LADDER_MAX) problems.push('off_ladder');
  }
  return problems;
};

/** The reviewer's own reason: typed, `LIMITS.reason` long, never prefilled. */
export const adminReasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

/** The body of `POST /cases/{id}/decide` for a draft that has no problems. */
export const decideBody = (
  draft: DecideDraft,
  reasons: readonly CaseReason[],
  adminReason: string,
  ladderVersion?: number,
) => {
  if (draft.decision === '') throw new Error('No decision');
  const decision = draft.decision;
  const reason = reasons.find((r) => r.code === draft.reasonCode);
  const note = draft.note.trim();
  return {
    decision,
    reason_code: draft.reasonCode,
    ...(MEMBER_DECISIONS.has(decision) && reason?.member_message_key
      ? { member_message_key: reason.member_message_key }
      : {}),
    ...(note ? { note } : {}),
    ...(TIMED_DECISIONS.has(decision) && draft.durationHours.trim() !== ''
      ? { duration_hours: Number(draft.durationHours.trim()) }
      : {}),
    ...(decision === 'restrict' && draft.scope.length > 0
      ? { scope: RESTRICTION_SCOPES.filter((scope) => draft.scope.includes(scope)) }
      : {}),
    ...(draft.needsOffLadder ? { off_ladder_reason: draft.offLadderReason.trim() } : {}),
    ...(ladderVersion !== undefined ? { ladder_version: ladderVersion } : {}),
    reason: adminReason.trim(),
  };
};

/** Only the claimer decides, and only a case still open to a decision. */
export const canDecide = (item: AdminCaseDetail, adminId: string | undefined) =>
  adminId !== undefined &&
  item.claimed_by?.admin_id === adminId &&
  item.status === 'claimed' &&
  !item.pending_approval_id;
