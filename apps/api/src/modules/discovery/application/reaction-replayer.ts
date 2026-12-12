import type { Reactions } from './reactions';

// The replayer MOD-06's pending replay calls after a Black Badge approval (GAP-MOD07-19). The
// shape is copied from `PendingActionReplayer` in
// `apps/api/src/modules/verification/application/pending-replay.ts` on MOD-06-API-08 (#420,
// commit 448cf591), which is not on this branch's base: the two match structurally, and
// `reaction-replayer.test.ts` fails if they drift. Registered in #420's `postgresPendingReplay`
// by the follow-up that lands once both chains are on develop; not registered anywhere yet.

/** #420's `PendingActionToReplay`. */
export interface PendingActionToReplayShape {
  id: string;
  memberId: string;
  kind: string;
  targetUserId: string | null;
  targetRef: string | null;
}

/** #420's `ReplayOutcome`. */
export type ReplayOutcomeShape = 'done' | 'dropped';

/** #420's `PendingActionReplayer`. */
export interface PendingActionReplayerShape {
  readonly kinds: readonly string[];
  /** Throws to leave the action open for the next attempt. */
  replay(
    action: PendingActionToReplayShape,
    options: { idempotencyKey: string },
  ): Promise<ReplayOutcomeShape>;
}

export const REPLAYED_REACTION_KINDS = ['like', 'somewhat'] as const;

const isReplayedKind = (kind: string): kind is (typeof REPLAYED_REACTION_KINDS)[number] =>
  (REPLAYED_REACTION_KINDS as readonly string[]).includes(kind);

/**
 * Runs a stored Like or Somewhat through the live reaction path, with `idempotencyKey` as its
 * client reaction id, so a retry after a crash returns the first outcome and writes nothing more.
 * `dropped` when the reaction can no longer apply (blocked pair, target gone, still not verified,
 * no target, a kind it does not replay); a transient error is thrown, so the action stays open.
 */
export const reactionReplayer = (reactions: Reactions): PendingActionReplayerShape => ({
  kinds: REPLAYED_REACTION_KINDS,
  async replay(action, { idempotencyKey }) {
    if (!isReplayedKind(action.kind) || action.targetUserId === null) return 'dropped';
    return reactions.replayPending({
      memberId: action.memberId,
      kind: action.kind,
      targetId: action.targetUserId,
      clientReactionId: idempotencyKey,
    });
  },
});
