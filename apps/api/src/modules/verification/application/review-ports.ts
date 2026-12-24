import type {
  BadgeDecisionSchema,
  BadgeQaVerdictRecordedSchema,
  BadgeQaVerdictSchema,
  BadgeQueuePageSchema,
  BadgeQueueQuerySchema,
  BadgeReviewSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { ApprovalActor, AuditContext, Scope } from '../../admin-access';

// The ports of A12, the Black Badge review (MOD-06-API-07).

/** Who is acting: the audit context, the admin and their scopes for `badges.review`. */
export interface BadgeActor {
  context: AuditContext;
  adminId: string;
  scopes: Scope[];
}

export type BadgeQueueQuery = z.output<typeof BadgeQueueQuerySchema>;
export type BadgeQueuePage = z.output<typeof BadgeQueuePageSchema>;
export type BadgeDecisionBody = z.output<typeof BadgeDecisionSchema>;
export type BadgeQaVerdictBody = z.output<typeof BadgeQaVerdictSchema>;
export type BadgeQaVerdictRecorded = z.output<typeof BadgeQaVerdictRecordedSchema>;
export type BadgeReviewView = z.output<typeof BadgeReviewSchema>;

/** What a write tells the service, for the stream events after commit. */
export interface BadgeWriteEffects {
  caseIds: string[];
  /** The member's country (or the case's), the events' scope. */
  country: string | null;
}

export interface BadgeWriteOutcome {
  review: BadgeReviewView;
  effects: BadgeWriteEffects;
}

/** A decision, and what "Also ban" needs after commit (rule 16). */
export interface BadgeDecideOutcome extends BadgeWriteOutcome {
  ban: { memberId: string; caseId: string | null; country: string | null } | null;
  /** The member an approval gave the badge to, whose entitlements changed (GAP-MOD06-18). */
  approvedMemberId: string | null;
  /** A failed forced re-verification withdrew this member's verification (P-0967, rule 23). */
  withdrawnMemberId: string | null;
}

/**
 * MOD-05's account signal, as the badge review uses it after an approval commits: `ent:{user_id}`
 * is cleared, then `entitlements.changed` goes to the member's sockets (GAP-MOD06-18, P-0960).
 */
export interface BadgeMemberSignal {
  entitlementsChanged(memberId: string): Promise<void>;
}

export interface BadgeReviewStore {
  queue(actor: BadgeActor, query: BadgeQueueQuery, timeoutMinutes: number): Promise<BadgeQueuePage>;
  qa(actor: BadgeActor, query: BadgeQueueQuery): Promise<BadgeQueuePage>;
  detail(actor: BadgeActor, applicationId: string): Promise<BadgeReviewView>;
  claim(
    actor: BadgeActor,
    applicationId: string,
    timeoutMinutes: number,
  ): Promise<BadgeWriteOutcome>;
  claimNext(actor: BadgeActor, timeoutMinutes: number): Promise<BadgeWriteOutcome>;
  release(actor: BadgeActor, applicationId: string): Promise<BadgeWriteOutcome>;
  decide(
    actor: BadgeActor,
    applicationId: string,
    input: BadgeDecisionBody,
    timeoutMinutes: number,
  ): Promise<BadgeDecideOutcome>;
  /**
   * Records the `member.ban` approval an "Also ban" opened on the case (`pending_approval_id`),
   * audited `badge.ban.link` as the deciding admin (MOD-01 rule 37: every admin write is audited).
   */
  recordBanApproval(actor: BadgeActor, caseId: string, approvalId: string): Promise<void>;
  verdict(
    actor: BadgeActor,
    caseId: string,
    input: BadgeQaVerdictBody,
  ): Promise<BadgeQaVerdictRecorded>;
}

/** Stream events after commit (the admin hub, `badges.review`). */
export interface BadgeEvents {
  caseClaimed(event: {
    caseIds: string[];
    claimedBy: string | null;
    country: string | null;
  }): Promise<void>;
  queueCounts(event: { country: string | null }): Promise<void>;
}

/**
 * Rule 16 "Also ban": A11's ban through the MOD-01 approval engine (`member.ban`, MOD-05-API-06).
 * `available` is false while no `member.ban` executor is registered (#403, GAP-MOD06-13).
 */
export interface BanRequester {
  available(): boolean;
  request(
    actor: ApprovalActor,
    input: { memberId: string; reason: string },
  ): Promise<{ ok: true; approvalId: string } | { ok: false; code: string }>;
}

/**
 * Whether the decider may ask for the ban now: null when they hold `users.ban` (with re-auth) in
 * a scope that covers the member; else the cause (`permission`, `reauth_required`, ...).
 */
export type BanAuthority = (member: { country: string | null }) => Promise<string | null>;
