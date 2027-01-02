import type { APPEAL_STATUSES, RESTRICTION_SCOPES } from '@1minitman/contracts';
import type { AccountStatus, RestrictionKind } from '../domain/standing';

// Ports of the member's standing and appeals (MOD-05-API-07). The member-administration module
// keeps one ports file per task, so tasks never edit the same file.

export type AppealStatus = (typeof APPEAL_STATUSES)[number];
export type RestrictionScope = (typeof RESTRICTION_SCOPES)[number];

/** One `account_restrictions` row of the member, with its reason's category. */
export interface RestrictionRow {
  id: string;
  kind: RestrictionKind;
  scope: RestrictionScope[];
  ends_at: string | null;
  lifted_at: string | null;
  created_at: string;
  member_message_key: string | null;
  reason_category: string | null;
  paid_days_credited: number;
}

export interface AppealRow {
  public_ref: string;
  status: AppealStatus;
}

/** The member's rows inside one member transaction (every method is bound to that member). */
export interface StandingTx {
  status(): Promise<AccountStatus | null>;
  /** Sanctions in force now: not lifted, and not ended. */
  liveRestrictions(): Promise<RestrictionRow[]>;
  /** The most recently lifted sanction. */
  lastLifted(): Promise<RestrictionRow | null>;
  /** One of the member's own sanctions, live or not; null for anyone else's. */
  restriction(id: string): Promise<RestrictionRow | null>;
  appealOf(restrictionId: string): Promise<AppealRow | null>;
  config(key: string): Promise<unknown>;
  /** The appeal and its `appeal` case; null when the sanction already has an appeal. */
  insertAppeal(restrictionId: string, text: string, slaHours: number): Promise<AppealRow | null>;
  // MOD-09-API-05 (P-0502, TRX-291): the age check, warnings and appeal evidence. Appended only.
  /** The member's newest age check, or null when none was ever asked for. */
  ageCheck(): Promise<AgeCheckRow | null>;
  /** The member's `warn` actions not reversed, newest first, from `since` on. */
  warnings(since: Date): Promise<WarningRow[]>;
  /** One of the member's own unreversed warnings; null for anything else. */
  warning(actionId: string): Promise<WarningRow | null>;
  appealOfAction(actionId: string): Promise<AppealRow | null>;
  /** An appeal of a warning and its `appeal` case; null when the warning already has one. */
  insertActionAppeal(actionId: string, text: string, slaHours: number): Promise<AppealRow | null>;
  /** Which of `mediaIds` are the member's own live `evidence`, with their status. */
  ownEvidence(mediaIds: readonly string[]): Promise<{ id: string; status: string }[]>;
  /** Attaches the member's evidence to their appeal (`appeal_evidence`). */
  attachEvidence(publicRef: string, mediaIds: readonly string[]): Promise<void>;
}

/** The member's newest `age_verification_requests` row, as `GET /v1/me/account-status` shows it. */
export interface AgeCheckRow {
  status: 'open' | 'passed' | 'failed' | 'expired';
  due_at: string | null;
  submitted_at: string | null;
}

/** A `warn` action on the member, with its reason's member text. */
export interface WarningRow {
  id: string;
  created_at: string;
  message_key: string | null;
  /** P-1483 (TRX-1258): the reason's own warning text (`member_warning_key`), when it has one. */
  member_warning_key: string | null;
}

export interface StandingStore {
  inTransaction<T>(memberId: string, run: (tx: StandingTx) => Promise<T>): Promise<T>;
}

/**
 * One legal version the member is asked to accept (`LegalPending`; MOD-16-API-01b, GAP-MOD16-22).
 * The member set-up module computes it; this module only carries it into the account status.
 */
export interface LegalPendingItem {
  kind: 'terms' | 'privacy' | 'guidelines';
  version: string;
  reaccept_from: string;
  effective_at: string | null;
  blocking: boolean;
}

/** The read-only `legal` block of the account status (GAP-MOD16-02, TRX-037). */
export interface LegalPendingPort {
  pendingFor(memberId: string): Promise<{ pending: LegalPendingItem[] }>;
}
