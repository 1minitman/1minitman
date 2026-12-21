import type { AdminSanctionOptions } from '@1minitman/contracts';
import { reasonsFor } from './member-actions';

// Resolve a duplicate account (MOD-05-ADM, P-0696; MOD-05 plan §4.1 rule 16, TRX-473): one of
// two accounts is closed and nothing is merged. A ban-evasion duplicate is banned with a sanction
// reason; an innocent one is scheduled for deletion with the 14-day grace. A second admin
// approves (`POST /admin/v1/members/duplicates/resolve`, `users.merge`). The API decides again
// (scope, the account's state, the reason code, production's refusal of `innocent` until a
// notice template exists, GAP-MOD05-13): this keeps the console from sending what it would refuse.

export type DuplicateOutcome = 'ban_evasion' | 'innocent';

/** Which of the two accounts is closed: the member whose record is open, or the other one. */
export type CloseWhich = 'this' | 'other';

const MEMBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A member id typed or pasted in: a whole UUID, lower-cased, or null. Never anything else. */
export const memberIdOf = (text: string): string | null => {
  const id = text.trim().toLowerCase();
  return MEMBER_ID.test(id) ? id : null;
};

/** The short id the console shows for a member ("…1a2b3c4d"), and the text typed to confirm. */
export const shortId = (id: string) => id.slice(-8);

export interface DuplicateDraft {
  /** The other account's id as typed (checked with `memberIdOf`). */
  otherId: string;
  /** Never chosen for the admin: which account closes is an explicit choice (coordinator). */
  close: CloseWhich | '';
  outcome: DuplicateOutcome | '';
  reasonCode: string;
}

export const EMPTY_DUPLICATE: DuplicateDraft = {
  otherId: '',
  close: '',
  outcome: '',
  reasonCode: '',
};

/**
 * The outcomes offered. A ban-evasion close needs `users.ban` and the member's sanction options
 * (P-0695), which answer to any sanction permission: without both, only "innocent" is offered, so
 * the merge path is never a way to ban for an admin who may not ban (coordinator, 20 Dec 2026;
 * review of #697).
 */
export const outcomesOffered = (canBan: boolean): DuplicateOutcome[] =>
  canBan ? ['ban_evasion', 'innocent'] : ['innocent'];

/** The reasons a ban-evasion close lists: those the server allows for a ban (rule 15). */
export const duplicateReasons = (options: AdminSanctionOptions | undefined) =>
  options ? reasonsFor('ban', options.reasons) : [];

/** Why the draft cannot be reviewed yet, or undefined when it can. */
export type DuplicateProblem = 'bad_id' | 'same_account' | 'no_close' | 'no_outcome' | 'no_code';

export const duplicateProblem = (
  memberId: string,
  draft: DuplicateDraft,
): DuplicateProblem | undefined => {
  const other = memberIdOf(draft.otherId);
  if (!other) return 'bad_id';
  if (other === memberId.toLowerCase()) return 'same_account';
  if (draft.close === '') return 'no_close';
  if (draft.outcome === '') return 'no_outcome';
  if (draft.outcome === 'ban_evasion' && draft.reasonCode === '') return 'no_code';
  return undefined;
};

/** The two accounts, kept and closed, as the draft names them; undefined until both are known. */
export const accountsOf = (
  memberId: string,
  draft: Pick<DuplicateDraft, 'otherId' | 'close'>,
): { keepId: string; closeId: string } | undefined => {
  const other = memberIdOf(draft.otherId);
  const self = memberId.toLowerCase();
  if (!other || other === self || draft.close === '') return undefined;
  return draft.close === 'this'
    ? { keepId: other, closeId: self }
    : { keepId: self, closeId: other };
};

/** The request body without the reason (added at confirm); undefined while the draft has a problem. */
export const duplicateBody = (
  memberId: string,
  draft: DuplicateDraft,
):
  | { keep_id: string; close_id: string; outcome: DuplicateOutcome; reason_code?: string }
  | undefined => {
  const accounts = accountsOf(memberId, draft);
  if (duplicateProblem(memberId, draft) || draft.outcome === '' || !accounts) return undefined;
  const { keepId, closeId } = accounts;
  return {
    keep_id: keepId,
    close_id: closeId,
    outcome: draft.outcome,
    ...(draft.outcome === 'ban_evasion' ? { reason_code: draft.reasonCode } : {}),
  };
};
