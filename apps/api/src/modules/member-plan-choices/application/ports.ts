import type { PENDING_ACTION_KINDS } from '@1minitman/contracts';

// MOD-10-API-07 (P-0514, TRX-301): what the member's lapse choices, GD2 and GD3 need from the
// database. Every function runs inside one member transaction (`withMemberTx`).

export type MemberRole = 'BASIC' | 'PENDING_REVIEW' | 'ACTIVE' | 'CLASSIC' | 'SUPER';
/** A pending action's kind (`pending_actions.kind`). */
export type PendingActionKind = (typeof PENDING_ACTION_KINDS)[number];
export type GoldStep = 'international' | 'safety_briefing';

/** An open `pending_actions` row of a paid gate (P-0877), as `PendingActionSummary`. */
export interface PendingActionRow {
  id: string;
  kind: PendingActionKind;
  gate: 'premium' | 'gold';
  target_user_id: string | null;
  target_ref: string | null;
  created_at: string;
  expires_at: string;
}

/** A subscription that will lapse: set to end at the period end, or in its grace period. */
export interface LapsingSubscription {
  id: string;
  plan: 'premium' | 'gold';
  /** When the lapse happens: the period end, or the grace end. */
  lapseAt: Date;
}

/** A role's limits after the lapse; `null` is no limit. */
export interface LapseLimits {
  photos: number | null;
  clips: number | null;
  conversations: number | null;
}

export interface LapseChoiceRow {
  subscription_id: string;
  to_role: MemberRole;
  kept_media_ids: string[];
  kept_conversation_ids: string[];
  hide_until: string;
  saved_at: string;
}

export interface BriefingAckRow {
  briefing_version: number;
  cards_viewed: number[];
  acknowledged_at: string;
  expires_at: string;
}

export interface MemberPlanChoicesTx {
  /** Takes the member's media lock (`media:{member}`), as the slot writers do. */
  lockMedia(): Promise<void>;
  lapsingSubscription(): Promise<LapsingSubscription | null>;
  /** `role_after_lapse()` (0120): the role at `at` without that subscription's grants. */
  roleAfterLapse(subscriptionId: string, at: Date): Promise<MemberRole>;
  /** The role's `media.photos_max`, `media.clips_max` and `chat.open_conversations`. */
  limitsOf(role: MemberRole): Promise<LapseLimits>;
  /** `lapse.hide_extras_days`; `null` while not set. */
  /**
   * P-1380 (TRX-1155): when a lapse at `from` ends its hide, by the database's own formula
   * (`lapse_hide_end`, migration 0370: `from` + GREATEST(LEAST(`lapse.hide_extras_days`, 90), 1)
   * days), the one apply_plan_lapse() uses; ISO 8601, null while the key is missing. Both the read
   * and the save use it (P-1380).
   */
  hideEnd(from: Date): Promise<string | null>;
  /** The member's own profile media among `ids`, with their kind and whether main. */
  ownMedia(
    ids: readonly string[],
  ): Promise<{ id: string; kind: 'photo' | 'clip'; main: boolean }[]>;
  /** The member's main photo, if any. */
  mainPhoto(): Promise<string | null>;
  /** The member's own open conversations (holding a chat slot) among `ids`. */
  ownOpenConversations(ids: readonly string[]): Promise<string[]>;
  /** P-0900: the saved choice for this subscription, or null. */
  savedLapseChoice(subscriptionId: string): Promise<LapseChoiceRow | null>;
  replaceLapseChoice(row: {
    subscriptionId: string;
    fromPlan: 'premium' | 'gold';
    toRole: MemberRole;
    keptMediaIds: readonly string[];
    keptConversationIds: readonly string[];
    hideUntil: Date;
  }): Promise<LapseChoiceRow>;

  /** The member's role and whether they hold a Black Badge (`users.is_verified`). */
  standing(): Promise<{ role: MemberRole; verified: boolean }>;
  /** Gold's `discovery.international_countries`; `null` while not set. */
  goldCountryCap(): Promise<number | null>;
  /** Of `codes`, those that take international members (`countries.allows_international`). */
  internationalCountries(codes: readonly string[]): Promise<string[]>;
  replaceCountries(codes: readonly string[]): Promise<string[]>;
  /** P-0938: the member's own country (`users.country`, as discovery reads it); null when unset. */
  homeCountry(): Promise<string | null>;
  /** The member's saved international countries, in order (P-0922). */
  savedCountries(): Promise<string[]>;
  /** Records a Gold flow step in `upgrade_progress` (once). */
  completeGoldStep(step: GoldStep): Promise<void>;

  /** The steps `upgrade_progress` holds for one flow (P-0877). */
  upgradeSteps(flow: 'premium' | 'gold'): Promise<string[]>;
  /** The gate's open, unexpired action, locked; null when none. */
  openPendingAction(gate: 'premium' | 'gold'): Promise<PendingActionRow | null>;
  completePendingAction(id: string): Promise<void>;
  /** Replaces the gate's open action with this one (one open per member and gate). */
  replacePendingAction(input: {
    kind: PendingActionKind;
    gate: 'premium' | 'gold';
    targetUserId: string | null;
    targetRef: string | null;
  }): Promise<PendingActionRow>;
  /** Another active member, not deleted, whom neither side has blocked. */
  targetAvailable(targetUserId: string): Promise<boolean>;

  /** `gold.briefing_refresh_months`; `null` while not set. */
  briefingRefreshMonths(): Promise<number | null>;
  /** An unexpired tick of this version, if one exists. */
  liveBriefingAck(version: number): Promise<BriefingAckRow | null>;
  insertBriefingAck(input: {
    version: number;
    cards: readonly number[];
    months: number;
  }): Promise<BriefingAckRow>;
}

export interface MemberPlanChoicesStore {
  inTransaction<T>(memberId: string, run: (tx: MemberPlanChoicesTx) => Promise<T>): Promise<T>;
}
