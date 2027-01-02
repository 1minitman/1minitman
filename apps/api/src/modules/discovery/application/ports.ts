import type {
  EnqueueNotification,
  RecordReactionInput,
  RecordReactionResult,
  Tx,
  UndoReactionInput,
  UndoReactionResult,
} from '@1minitman/db';
import type { ServerFrame } from '@1minitman/contracts';

/** The pair's active match as it stood before a reaction. */
export interface PairMatch {
  id: string;
  kind: 'match' | 'maybe';
}

/** What the reaction service reads and writes, all inside one member transaction. */
export interface ReactionStore {
  /** A member transaction (`app.user_id` set): row-level security applies. */
  inMemberTx<T>(memberId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** The member's local date, `YYYY-MM-DD` (`profiles.timezone`). */
  localDay(tx: Tx, memberId: string, now: Date): Promise<string>;
  /** True when the member already sent this `client_reaction_id`: `record` will replay it. */
  isReplay(tx: Tx, actorId: string, clientReactionId: string): Promise<boolean>;
  /**
   * Takes the pair's advisory lock (the one `record_reaction()` takes; re-entrant within the
   * transaction) and reads the pair's active match, so "did this reaction make or upgrade it" is
   * decided against a state no other reaction of the pair can change meanwhile.
   */
  lockPairMatch(tx: Tx, actorId: string, targetId: string): Promise<PairMatch | null>;
  /**
   * GAP-MOD07-24: the target can be reacted to: `users.status = 'active'` and a profile the actor
   * may read (`profiles_read` hides a hidden profile, and a blocked pair's, from members). A blocked
   * pair still counts as available here, so `record_reaction()` answers it as blocked.
   */
  targetAvailable(tx: Tx, actorId: string, targetId: string): Promise<boolean>;
  /** P-1441 (TRX-1216): the actor paused their profile, so they start no new like or pass. */
  actorPaused(tx: Tx, actorId: string): Promise<boolean>;
  record(tx: Tx, input: RecordReactionInput): Promise<RecordReactionResult>;
  undo(tx: Tx, input: UndoReactionInput): Promise<UndoReactionResult>;
  /** `reactions.undo_until` (a Pass's Undo deadline); null for a Like or Somewhat. */
  undoUntil(tx: Tx, reactionId: string): Promise<Date | null>;
  /**
   * `matches.intro_expires_at`, and the whole hours left until it from the transaction's start
   * (N03's `{hours}`: the window, `intro.window_hours`, for a new match; what is left of it for a
   * maybe upgraded later, whose expiry is kept, rule 7).
   */
  introWindow(tx: Tx, matchId: string): Promise<{ expiresAt: Date; hoursLeft: number }>;
  /** `profiles.nickname` (N03's `{name}`; P-1030: never the legal first name, migration 0299). */
  nickname(tx: Tx, memberId: string): Promise<string>;
  /** A boolean entitlement of the member's role (`v_member_entitlements`). */
  hasEntitlement(tx: Tx, memberId: string, key: string): Promise<boolean>;
}

/** MOD-11's enqueue port (`SurfaceDeps.notifications.outbox`), in the reaction's transaction. */
export interface ReactionOutbox {
  enqueue(tx: Tx, notification: EnqueueNotification): Promise<unknown>;
}

/** `gateway.publishToUser`, after the transaction commits. May reject; the caller never throws. */
export type PublishToUser = (memberId: string, frame: ServerFrame) => Promise<void>;
