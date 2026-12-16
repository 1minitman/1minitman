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
}

export interface StandingStore {
  inTransaction<T>(memberId: string, run: (tx: StandingTx) => Promise<T>): Promise<T>;
}
