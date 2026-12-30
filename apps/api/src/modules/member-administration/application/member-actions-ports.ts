import type { AuditContext } from '../../admin-access';

// Ports of the non-sanction member actions (MOD-05-API-04). One ports file per task.

/** The admin acting, as the audit row records them. */
export type Actor = Extract<AuditContext, { actorKind: 'admin' }>;

export interface RectifyChange {
  first_name?: string;
  last_name?: string | null;
  locale?: 'en' | 'pcm' | 'fr';
  country?: string;
}

export type ClearableField = 'bio' | 'status_note' | 'job_title' | 'employer';

export interface ReverificationInput {
  reasonCode: string;
  note?: string;
}

/**
 * Each method makes one change and its audit row in one admin transaction, and throws a
 * `ProblemError` (`not_found` for an unknown or erased member, `illegal_state`, `validation`).
 * The returned lists name the fields that changed.
 */
export interface MemberActionStore {
  rectify(actor: Actor, memberId: string, change: RectifyChange): Promise<string[]>;
  resetNickname(actor: Actor, memberId: string): Promise<string[]>;
  clearContent(
    actor: Actor,
    memberId: string,
    fields: readonly ClearableField[],
    reasonCode: string,
  ): Promise<string[]>;
  hideProfile(actor: Actor, memberId: string): Promise<string[]>;
  /** The ids of the sessions revoked; the caller puts them on the deny list after commit. */
  revokeSessions(actor: Actor, memberId: string): Promise<string[]>;
  grant(
    actor: Actor,
    memberId: string,
    plan: 'premium' | 'gold',
    endsAt: string,
  ): Promise<{ grant_id: string; role: string }>;
  credit(
    actor: Actor,
    memberId: string,
    days: number,
    reason: 'service_issue' | 'goodwill',
  ): Promise<{ credit_id: string }>;
  /** `admin.bulk_action_max`. */
  bulkMax(): Promise<number>;
  /**
   * A11 "Ask to re-verify" (MOD-06 rule 23, P-0967): the open request, its case and the badge
   * application at `face_check` on the member's original purchase, in one transaction.
   */
  requestReverification(
    actor: Actor,
    memberId: string,
    input: ReverificationInput,
  ): Promise<{ request_id: string; case_id: string; application_id: string }>;
}

/** Rule 2: false for an unknown or erased member and for one outside the admin's scope. */
export interface MemberScope {
  inScope(adminId: string, permission: string, memberId: string): Promise<boolean>;
}

/** The sessions' deny list (`sess:deny:{session}`), set after the revoking transaction commits. */
export interface SessionDenyList {
  deny(sessionIds: string[]): Promise<void>;
}

/**
 * The member's billing (MOD-10's `billingPort` in main.ts since P-1284, TRX-1058). Credits are
 * applied by MOD-05-API-04; the web (Flutterwave) subscription is paused and resumed around a
 * suspension by MOD-05-API-05 (rules 11–12, AD-25: store subscriptions keep billing), which also
 * asks how many paid days a suspension cost (GAP-MOD05-10; MOD-10's adapter since P-1284).
 */
export interface BillingPort {
  applyCredit(creditId: string): Promise<{ applied: boolean }>;
  pauseWebSubscription(memberId: string): Promise<void>;
  resumeWebSubscription(memberId: string): Promise<void>;
  /** Paid days the member lost since `since` (the suspension's start). */
  lostPaidDays(memberId: string, since: Date): Promise<number>;
  /** Rule 13: a banned member's web subscription ends at its period end (MOD-10). */
  cancelWebSubscriptionAtPeriodEnd(memberId: string): Promise<void>;
}

export interface ActionLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}
