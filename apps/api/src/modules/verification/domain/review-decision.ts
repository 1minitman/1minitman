import type { FieldCode } from '@1minitman/contracts';

// A12's decision as a plan (MOD-06-API-07; MOD-06 plan §4.3 rules 13–16, [ADM A12]). Pure: the
// store checks the reason catalogue, the vendor result, the payment and the claim, then applies
// the plan in one transaction.

export type BadgeDecisionKind = 'approve' | 'needs_fix' | 'not_approved';

export interface BadgeDecisionInput {
  decision: BadgeDecisionKind;
  fix_step?: string | undefined;
  reason_code?: string | undefined;
  member_message_key?: string | undefined;
  note?: string | undefined;
  is_fraud?: boolean | undefined;
  also_ban?: boolean | undefined;
}

export interface BadgeDecisionPlan {
  decision: BadgeDecisionKind;
  /** `badge_status_t` after the decision. */
  status: 'approved' | 'needs_fix' | 'not_approved';
  /** `moderation_action_t` of the case and the ledger row. */
  action: 'approve_badge' | 'badge_needs_fix' | 'reject_badge';
  /** The audit action (§4.1 admin table). */
  audit: 'badge.approve' | 'badge.needs_fix' | 'badge.not_approve';
  /** The `decision_reasons.domain` the reason code and member message come from. */
  reasonDomain: 'badge_fix' | 'badge_not_approved' | null;
  fixStep: string | null;
  reasonCode: string | null;
  memberMessageKey: string | null;
  note: string | null;
  isFraud: boolean;
  /** N12 approved, N13 needs fix, N29 not approved (not fraud); none for fraud. */
  template: 'N12' | 'N13' | 'N29' | null;
  /** Rule 16: ask for a ban through A11's approval after the decision commits. */
  alsoBan: boolean;
}

export interface DecisionFieldError {
  path: string;
  code: FieldCode;
  message: string;
}

/** The step a member can never be sent back to: a fix never charges again (rule 14). */
export const NEVER_A_FIX_STEP = 'pay';

const required = (path: string, message: string): DecisionFieldError => ({
  path,
  code: 'required',
  message,
});
const notAllowed = (path: string, message: string): DecisionFieldError => ({
  path,
  code: 'not_allowed',
  message,
});

/** The plan for `input`, or the field errors that refuse it (422 `validation`). */
export const planBadgeDecision = (
  input: BadgeDecisionInput,
): BadgeDecisionPlan | { errors: DecisionFieldError[] } => {
  const errors: DecisionFieldError[] = [];
  const fraud = input.is_fraud === true;
  if (input.also_ban === true && !(input.decision === 'not_approved' && fraud)) {
    errors.push(notAllowed('also_ban', 'Also ban goes with a fraud refusal only'));
  }
  if (input.decision !== 'needs_fix' && input.fix_step !== undefined) {
    errors.push(notAllowed('fix_step', 'A fix step goes with needs_fix only'));
  }
  if (input.decision !== 'not_approved' && fraud) {
    errors.push(notAllowed('is_fraud', 'Fraud goes with not_approved only'));
  }
  if (input.decision === 'approve') {
    if (input.reason_code !== undefined) {
      errors.push(notAllowed('reason_code', 'An approval takes no reason code'));
    }
    if (input.member_message_key !== undefined) {
      errors.push(notAllowed('member_message_key', 'An approval takes no member message'));
    }
  } else {
    // Rule 14 and 15 (`ck_badge_decision`): a reason code and the member's message.
    if (input.reason_code === undefined) errors.push(required('reason_code', 'Pick a reason'));
    if (input.member_message_key === undefined) {
      errors.push(required('member_message_key', 'Pick the reason the member sees'));
    }
  }
  if (input.decision === 'needs_fix') {
    // Rule 14: exactly one step, and never the payment.
    if (input.fix_step === undefined)
      errors.push(required('fix_step', 'Pick the one step to redo'));
    else if (input.fix_step === NEVER_A_FIX_STEP) {
      errors.push(notAllowed('fix_step', 'A fix never charges again: pay is not a fix step'));
    }
  }
  if (errors.length > 0) return { errors };

  const shared = {
    reasonCode: input.reason_code ?? null,
    memberMessageKey: input.member_message_key ?? null,
    note: input.note ?? null,
  };
  switch (input.decision) {
    case 'approve':
      return {
        ...shared,
        decision: 'approve',
        status: 'approved',
        action: 'approve_badge',
        audit: 'badge.approve',
        reasonDomain: null,
        fixStep: null,
        isFraud: false,
        template: 'N12',
        alsoBan: false,
      };
    case 'needs_fix':
      return {
        ...shared,
        decision: 'needs_fix',
        status: 'needs_fix',
        action: 'badge_needs_fix',
        audit: 'badge.needs_fix',
        reasonDomain: 'badge_fix',
        fixStep: input.fix_step!,
        isFraud: false,
        template: 'N13',
        alsoBan: false,
      };
    case 'not_approved':
      return {
        ...shared,
        decision: 'not_approved',
        status: 'not_approved',
        action: 'reject_badge',
        audit: 'badge.not_approve',
        reasonDomain: 'badge_not_approved',
        fixStep: null,
        isFraud: fraud,
        template: fraud ? null : 'N29',
        alsoBan: fraud && input.also_ban === true,
      };
  }
};
