import { CASE_DECISIONS } from '@1minitman/contracts';
import type { Scope } from '../../admin-access';

// A14 cases as rules without a database (MOD-09-API-06, P-0487; plan §4.3 rules 13–15, 18–21;
// TRX-279). The claim mechanics are the shared review queue's (MOD-04-API-05, R29).

/**
 * The case kinds A14 reviews, each its own queue (key = kind = the `queue` scope value).
 * `payment_risk` holds the chargeback review cases (MOD-10 rule 23, P-0870).
 */
export const SAFETY_CASE_KINDS = [
  'report',
  'safety_escalation',
  'abuse_rule_hit',
  'payment_risk',
] as const;
export type SafetyCaseKind = (typeof SAFETY_CASE_KINDS)[number];

export const isSafetyCaseKind = (kind: string): kind is SafetyCaseKind =>
  (SAFETY_CASE_KINDS as readonly string[]).includes(kind);

/**
 * MOD-10 rule 23 (P-0870; TRX-645; GAP-MOD10-100, the owner's decision of 23 Dec 2026): the case
 * a lost card dispute opens (the worker's `billing.disputes_sync` and `billing.sync`), one per
 * dispute. It suggests a restriction with source `chargeback`; nothing is applied until a
 * moderator confirms it through the `sanction` decision, or dismisses it.
 */
export const CHARGEBACK_CASE = { kind: 'payment_risk', sourceTable: 'disputes' } as const;

export const isChargebackCase = (row: { kind: string; source_table: string }): boolean =>
  row.kind === CHARGEBACK_CASE.kind && row.source_table === CHARGEBACK_CASE.sourceTable;

/** What a chargeback review case suggests (the seeded sanction reason `chargeback`). */
export const CHARGEBACK_SUGGESTION = {
  action: 'restrict',
  source: 'chargeback',
  reason_code: 'chargeback',
} as const;

/** The `account_restrictions.source` a case's confirmed restriction carries. */
export const restrictionSourceOf = (row: {
  kind: string;
  source_table: string;
}): 'chargeback' | 'moderator' => (isChargebackCase(row) ? 'chargeback' : 'moderator');

/** The permission a reviewer holds to work an A14 queue (also the routes' claim permission). */
export const QUEUE_PERMISSION = 'cases.claim';

/** What the visibility rule reads of a case. */
export interface CaseScopeTarget {
  kind: string;
  status: string;
  country: string | null;
  claimedBy: string | null;
}

/**
 * Rule 15: a queue-scoped reviewer sees only their queue's unclaimed cases and their own claims; a
 * country-scoped admin sees only that country; `own` sees the admin's own claims; a city scope
 * sees no case (cases carry no city). Anything else is 404 to the caller.
 */
export const caseVisible = (
  scopes: readonly Scope[],
  target: CaseScopeTarget,
  adminId: string,
): boolean =>
  isSafetyCaseKind(target.kind) &&
  scopes.some((scope) => {
    switch (scope.kind) {
      case 'global':
        return true;
      case 'country':
        return scope.value !== null && target.country === scope.value;
      case 'queue':
        return (
          scope.value !== null &&
          target.kind === scope.value &&
          (target.claimedBy === null || target.claimedBy === adminId)
        );
      case 'own':
        return target.claimedBy === adminId;
      case 'city':
        return false;
    }
  });

/**
 * P-1236 (TRX-1010): rule 15 for the admin stream's `cases` events. The event's scope is the case
 * (`queue` = kind, `country`, `owner` = who has claimed it), read by `caseVisible` itself, so a
 * queue-scoped reviewer never hears of a case another reviewer has claimed.
 */
export const caseStreamVisible = (
  scopes: readonly Scope[],
  target: { queue?: string; country?: string; owner?: string },
  adminId: string,
): boolean =>
  target.queue !== undefined &&
  caseVisible(
    scopes,
    {
      kind: target.queue,
      status: '',
      country: target.country ?? null,
      claimedBy: target.owner ?? null,
    },
    adminId,
  );

export type CaseDecision = (typeof CASE_DECISIONS)[number];

/** How a decision is carried out. */
export type DecisionRoute =
  /** Closed here: the case decided, a `moderation_actions` row, the report resolved (rule 18). */
  | { kind: 'close'; action: 'dismiss' }
  /** Back to the queue at the top priority (TRX-280). */
  | { kind: 'escalate' }
  /** A sanction through MOD-05's commands (the RestrictionPort; GAP-MOD09-40). */
  | { kind: 'sanction'; action: 'warn' | 'restrict' | 'suspend' | 'ban' }
  /** No owning command yet: 422 `validation`, field code `not_allowed` (GAP-MOD09-41). */
  | { kind: 'not_allowed' };

/** The sanctions-ladder category of an under-18 finding (MOD-05's `MINOR_CATEGORY`). */
export const MINOR_REASON_CATEGORY = 'minor';

/**
 * The decisions a case may give with a sanction reason (P-0807, TRX-582), as decide enforces them:
 * none that a case cannot carry out (GAP-MOD09-41); dismiss, escalate and ban with any active
 * reason; never a warning, restriction or suspension for a `minor` reason (rule 15, P-0673); a
 * restriction or suspension only with a reason that has a member message (MOD-05's command needs
 * it). The console offers only these; the decide path still refuses the rest on its own.
 */
export const caseReasonDecisions = (reason: {
  category: string | null;
  member_message_key: string | null;
}): CaseDecision[] =>
  CASE_DECISIONS.filter((decision) => {
    const route = routeDecision(decision);
    if (route.kind === 'not_allowed') return false;
    if (route.kind !== 'sanction' || route.action === 'ban') return true;
    if (reason.category === MINOR_REASON_CATEGORY) return false;
    return route.action === 'warn' || reason.member_message_key !== null;
  });

export const routeDecision = (decision: CaseDecision): DecisionRoute => {
  switch (decision) {
    case 'dismiss':
      return { kind: 'close', action: 'dismiss' };
    case 'escalate':
      return { kind: 'escalate' };
    case 'warn':
    case 'restrict':
    case 'suspend':
    case 'ban':
      return { kind: 'sanction', action: decision };
    case 'hide_content':
    case 'remove_content':
    case 'approve_group':
    case 'remove_group':
    case 'refund':
      return { kind: 'not_allowed' };
  }
};
