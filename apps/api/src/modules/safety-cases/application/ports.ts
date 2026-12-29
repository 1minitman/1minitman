import type {
  AdminCaseDecideSchema,
  AdminCaseListQuerySchema,
  AdminCaseSchema,
  AdminCaseDetailSchema,
  AdminCaseLadderSchema,
  AdminCaseListItemSchema,
  AdminCaseReasonListSchema,
  AdminCasePageSchema,
} from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import type { z } from 'zod';
import type { AuditContext, AuditFn, Scope } from '../../admin-access';

// The ports of A14 cases (MOD-09-API-06, P-0487; TRX-279). `MOD-09-API-06b` (P-0490) adds its
// watch, age-check and QA routes beside these and imports `CaseActor`, `caseInScope` and the
// RestrictionPort; it does not edit this file.

/** Who is acting: the audit context, the admin and their scopes for the route's permission. */
export interface CaseActor {
  context: AuditContext;
  adminId: string;
  scopes: Scope[];
}

export type CaseListQuery = z.output<typeof AdminCaseListQuerySchema>;
export type CaseDecideInput = z.output<typeof AdminCaseDecideSchema>;
export type CaseView = z.input<typeof AdminCaseSchema>;
export type CaseDetailView = z.input<typeof AdminCaseDetailSchema>;
/** A row of the list: no `subject.country` and no `dispute` (P-1043 (TRX-819)). */
export type CaseListItem = z.input<typeof AdminCaseListItemSchema>;
export type CasePage = z.input<typeof AdminCasePageSchema>;
export type CaseReasonList = z.input<typeof AdminCaseReasonListSchema>;
export type CaseLadder = z.input<typeof AdminCaseLadderSchema>;

/** A sanction a case decides (warn, restrict, suspend, ban), carried out by MOD-05's commands. */
export interface SanctionRequest {
  caseId: string;
  memberId: string;
  action: 'warn' | 'restrict' | 'suspend' | 'ban';
  reasonCode: string;
  memberMessageKey?: string;
  durationHours?: number;
  scope?: string[];
  note?: string;
  /** Rule 26: what the ladder suggested, for the command's `moderation_actions.ladder_suggestion`. */
  ladderSuggestion?: unknown;
  /** Rule 26: why the decision leaves the ladder, for `moderation_actions.off_ladder_reason`. */
  offLadderReason?: string;
  /**
   * MOD-10 rule 23 (P-0870): a restriction confirmed on a chargeback review case carries
   * `account_restrictions.source = 'chargeback'`; absent, the moderator's (`moderator`).
   */
  restrictionSource?: 'chargeback';
}

/** What MOD-05's command answers: done (its action row), or sent for a second admin (rule 20). */
export type SanctionResult =
  | {
      kind: 'applied';
      actionId: string;
      /**
       * P-0650 (TRX-431): what waits for the case's commit (sessions denied, the account signal,
       * billing). The store runs it after its transaction commits, never inside it; it never
       * rejects (a failure is logged, the sanction stands).
       */
      afterCommit?: () => Promise<void>;
    }
  | {
      kind: 'pending_approval';
      approvalId: string;
      expiresAt: string;
      /** P-0681: the request's announcement, after the decision's transaction commits. */
      afterCommit?: () => Promise<void>;
    };

/**
 * MOD-05's sanction commands, run in the case's own transaction so the case, the sanction, the
 * ledger and the audit commit together. Until MOD-05's commands are on `develop` (#395, #403) the
 * port is `unavailableRestrictions`: 503 `dependency_unavailable` (GAP-MOD09-40, PLACEHOLDER).
 * P-0490's failed age check bans through this port with reason `minor` (rule 19).
 */
export interface RestrictionPort {
  /**
   * `audit`: the case transaction's own audit (P-0650), so the sanction's audit row is announced
   * with the case's. A restrict or suspend needs it; a ban (P-0681) does not yet.
   */
  apply(
    tx: Tx,
    actor: CaseActor,
    request: SanctionRequest,
    audit?: AuditFn,
  ): Promise<SanctionResult>;
  /**
   * P-0680 (TRX-460): lifts the automatic restriction the case holds (an abuse rule's, with no
   * end, pending review), in the case's transaction, by MOD-05's lift: N35, its audit row, the
   * moderator as `lifted_by`. A dismissal runs it; `apply` runs it itself before a restriction or
   * a suspension replaces it. Without it, a case holding one refuses the dismissal (503), so no
   * automatic restriction outlives its case.
   */
  releaseAutomatic?(
    tx: Tx,
    actor: CaseActor,
    request: { caseId: string; note?: string },
    audit: AuditFn,
  ): Promise<{ lifted: boolean; afterCommit?: () => Promise<void> }>;
}

/** Stream events after commit, and the in-transaction decide hook. */
export interface SafetyCaseEvents {
  /** `case.claimed`: claimed, released or assigned (`claimedBy` null on release). */
  caseClaimed(event: {
    queue: string;
    caseIds: string[];
    claimedBy: string | null;
    country: string | null;
  }): Promise<void>;
  /** `case.updated`: decided, escalated or assigned. */
  caseUpdated(event: {
    queue: string;
    caseIds: string[];
    status: string;
    country: string | null;
    /** Who has the case claimed after the change; the stream's scope (P-1236). */
    claimedBy: string | null;
  }): Promise<void>;
  /** `queue.counts`: a queue's open count changed (on change; GAP-MOD09-43). */
  queueCounts(event: { queue: string; country: string | null }): Promise<void>;
}

/**
 * Runs inside the decide transaction, after the case is decided. No-op by default; P-0490 wires
 * the watchers' notifications here.
 */
export type CaseDecidedHook = (
  tx: Tx,
  event: { caseId: string; decision: string; actorId: string },
) => Promise<void>;

/** A decide answer: the decided case, or a ban sent for its second admin (202, rule 20). */
export type CaseDecideAnswer =
  | { kind: 'decided'; case: CaseView }
  | { kind: 'pending_approval'; approvalId: string; expiresAt: string };

/** The A14 case service the routes call (application/cases.ts). */
export interface SafetyCases {
  list(actor: CaseActor, query: CaseListQuery): Promise<CasePage>;
  detail(actor: CaseActor, caseId: string): Promise<CaseDetailView>;
  /** P-0807: the active sanction reasons with the decisions each allows. */
  reasons(): Promise<CaseReasonList>;
  /** P-1200 (GAP-MOD09-89): the ladder's suggestion per reason for the case's member. */
  ladder(actor: CaseActor, caseId: string): Promise<CaseLadder>;
  claimNext(actor: CaseActor, input: { kind: string; reason: string }): Promise<CaseView>;
  claim(actor: CaseActor, caseId: string): Promise<CaseView>;
  release(actor: CaseActor, caseId: string): Promise<CaseView>;
  assign(actor: CaseActor, caseId: string, input: { admin_id: string }): Promise<CaseView>;
  decide(actor: CaseActor, caseId: string, input: CaseDecideInput): Promise<CaseDecideAnswer>;
}

/** What a write tells the service, for the stream events after commit. */
export interface CaseEffects {
  queue: string;
  country: string | null;
  caseId: string;
  status: string;
  claimedBy: string | null;
  /** The case left or joined a queue's open count. */
  countsChanged: boolean;
}

export type CaseOutcome = { case: CaseView; effects: CaseEffects };

export type DecideOutcome =
  | { kind: 'decided'; case: CaseView; effects: CaseEffects }
  | { kind: 'pending_approval'; approvalId: string; expiresAt: string; effects: CaseEffects };

/** A14's store (infrastructure/case-store.ts): one admin transaction per call. */
export interface CaseStore {
  list(actor: CaseActor, query: CaseListQuery): Promise<CasePage>;
  detail(actor: CaseActor, caseId: string): Promise<CaseDetailView>;
  reasons(): Promise<CaseReasonList>;
  ladder(actor: CaseActor, caseId: string): Promise<CaseLadder>;
  claimNext(actor: CaseActor, kind: string, timeoutMinutes: number): Promise<CaseOutcome>;
  claim(actor: CaseActor, caseId: string, timeoutMinutes: number): Promise<CaseOutcome>;
  release(actor: CaseActor, caseId: string): Promise<CaseOutcome>;
  assign(actor: CaseActor, caseId: string, adminId: string): Promise<CaseOutcome>;
  decide(actor: CaseActor, caseId: string, input: CaseDecideInput): Promise<DecideOutcome>;
}
