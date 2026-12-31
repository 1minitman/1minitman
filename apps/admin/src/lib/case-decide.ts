import {
  type AdminCaseDetailSchema,
  type AdminCaseLadderSchema,
  type AdminCaseReasonSchema,
  type AdminMacroSchema,
  CASE_DECISIONS,
  RESTRICTION_SCOPES,
} from '@1minitman/contracts';
import { formatUsd } from '@1minitman/i18n';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A14's decide panel (MOD-09-ADM-01b, P-0789; MOD-09 plan §3.2, rules 15, 18, 20, 26): the
// decision, a reason code from `GET /cases/reasons` (P-0807) and only the decisions the server
// accepts with it, the member's message (the reason's own), the length and scope of a restriction
// or suspension, a note, and the reviewer's own reason: typed, never prefilled (coordinator,
// 21 Dec 2026). P-1200 (GAP-MOD09-89): the ladder's suggestion for the reason is read before the
// decision (`GET /cases/{id}/ladder`) and shown; a decision off it asks why before it is sent. A
// 422 on `off_ladder_reason` (the ladder read failed, or moved on) still asks and sends again.

export type AdminCaseDetail = z.infer<typeof AdminCaseDetailSchema>;
export type CaseReason = z.infer<typeof AdminCaseReasonSchema>;
export type CaseLadder = z.infer<typeof AdminCaseLadderSchema>;
export type LadderSuggestion = NonNullable<CaseLadder['items'][number]['suggestion']>;
export type CaseDecision = (typeof CASE_DECISIONS)[number];
export type RestrictionScope = (typeof RESTRICTION_SCOPES)[number];
export type SafetyMacro = z.infer<typeof AdminMacroSchema>;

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
  /** Asked for when the decision leaves the ladder: seen before sending, or said by decide. */
  offLadderReason: string;
  needsOffLadder: boolean;
  /** P-0790: the macro the draft came from; dropped when the decision changes (GAP-MOD09-76). */
  macroId: string | null;
  /** The macro's own member message, when it sets one; else the reason's. */
  macroMessageKey: string | null;
}

export const emptyDraft = (): DecideDraft => ({
  decision: '',
  reasonCode: '',
  durationHours: '',
  scope: [],
  note: '',
  offLadderReason: '',
  needsOffLadder: false,
  macroId: null,
  macroMessageKey: null,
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
  else if (
    MEMBER_DECISIONS.has(draft.decision) &&
    !(draft.macroMessageKey ?? reason.member_message_key)
  ) {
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
    ...(MEMBER_DECISIONS.has(decision) && (draft.macroMessageKey ?? reason?.member_message_key)
      ? { member_message_key: draft.macroMessageKey ?? reason?.member_message_key }
      : {}),
    ...(note ? { note } : {}),
    ...(draft.macroId ? { macro_id: draft.macroId } : {}),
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

/**
 * P-1200: the ladder's suggestion for the draft's reason, for a decision that acts on the member
 * (rule 26 judges sanctions only); null without one, or before the ladder is read.
 */
export const ladderSuggestion = (
  ladder: CaseLadder | undefined,
  draft: Pick<DecideDraft, 'decision' | 'reasonCode'>,
): LadderSuggestion | null => {
  if (!ladder || draft.decision === '' || !MEMBER_DECISIONS.has(draft.decision)) return null;
  return ladder.items.find((item) => item.reason_code === draft.reasonCode)?.suggestion ?? null;
};

/**
 * Rule 26 as decide applies it (`offLadder`, coordinator 14 Dec 2026): another action, or another
 * length (none counts as a length), leaves the ladder; the restriction scope does not.
 */
export const leavesLadder = (
  draft: Pick<DecideDraft, 'decision' | 'durationHours'>,
  suggestion: LadderSuggestion | null,
): boolean => {
  if (!suggestion || draft.decision === '') return false;
  const hours =
    TIMED_DECISIONS.has(draft.decision) && draft.durationHours.trim() !== ''
      ? Number(draft.durationHours.trim())
      : null;
  return (
    suggestion.step.action !== draft.decision || (suggestion.step.duration_hours ?? null) !== hours
  );
};

/** Only the claimer decides, and only a case still open to a decision. */
export const canDecide = (item: AdminCaseDetail, adminId: string | undefined) =>
  adminId !== undefined &&
  item.claimed_by?.admin_id === adminId &&
  item.status === 'claimed' &&
  !item.pending_approval_id;

/**
 * P-0790: a safety macro is usable here only if its decision is one a case can give and its
 * reason still allows that decision (P-0807's list); a half-valid macro is never applied.
 */
export const macroUsable = (macro: SafetyMacro, reasons: readonly CaseReason[]): boolean => {
  const decision = macro.decision as CaseDecision | null;
  if (!decision || !(CASE_DECISIONS as readonly string[]).includes(decision)) return false;
  return reasonsFor(reasons, decision).some((reason) => reason.code === macro.reason_code);
};

/** `{nickname}` and `{public_ref}` in a macro's note: "Erased member", empty off a report. */
export const fillNote = (
  template: string,
  context: { nickname: string | null; erased: boolean; publicRef: string | null },
  erasedLabel: string,
): string =>
  template
    .split('{nickname}')
    .join(context.erased ? erasedLabel : (context.nickname ?? ''))
    .split('{public_ref}')
    .join(context.publicRef ?? '');

/**
 * The draft a usable macro makes: its decision, reason, length, scope and filled note; its member
 * message if it sets one. The reviewer's own reason is not part of a draft: they still type it.
 */
export const draftFromMacro = (macro: SafetyMacro, note: string): DecideDraft => ({
  ...emptyDraft(),
  decision: macro.decision as CaseDecision,
  reasonCode: macro.reason_code ?? '',
  durationHours:
    macro.duration_hours !== null && TIMED_DECISIONS.has(macro.decision as CaseDecision)
      ? String(macro.duration_hours)
      : '',
  scope:
    macro.decision === 'restrict' && macro.restriction_scope ? [...macro.restriction_scope] : [],
  note,
  macroId: macro.id,
  macroMessageKey: macro.member_message_key,
});

// A chargeback review case (MOD-10 rule 23, P-0870; P-0872, coordinator rulings of 23 Dec 2026):
// the case suggests a restriction with reason `chargeback`; nothing applies it but a moderator.

/** The suggestion still applies: the case suggests one and its dispute is still lost. */
export const suggestionApplies = (item: Pick<AdminCaseDetail, 'suggestion' | 'dispute'>) =>
  Boolean(item.suggestion) && item.dispute?.status === 'lost';

/**
 * What "Use the suggestion" fills: the decision and the reason code only, never the reviewer's
 * reason, note, length or scope (Q1). Null when the suggestion no longer applies (Q3), or when
 * the reasons this reviewer may give do not offer `chargeback` for a restriction (Q1).
 */
export const suggestionDraft = (
  item: Pick<AdminCaseDetail, 'suggestion' | 'dispute'>,
  reasons: readonly CaseReason[],
): DecideDraft | null => {
  if (!suggestionApplies(item) || !item.suggestion) return null;
  const decision = item.suggestion.action;
  const code = item.suggestion.reason_code;
  if (!reasonsFor(reasons, decision).some((reason) => reason.code === code)) return null;
  return { ...emptyDraft(), decision, reasonCode: code };
};

/**
 * A restriction or suspension with no length has no end date (the API's open-ended sanction):
 * the confirmation says so plainly first (Q2), so none is applied without end by accident.
 */
export const isOpenEnded = (draft: Pick<DecideDraft, 'decision' | 'durationHours'>) =>
  draft.decision !== '' && TIMED_DECISIONS.has(draft.decision) && draft.durationHours.trim() === '';

/** US cents in the brand format ("$9.75", "$1,234.56"): the shared `formatUsd` (P-1373). */
export const usdFromCents = (cents: number) => formatUsd(Math.round(cents));
