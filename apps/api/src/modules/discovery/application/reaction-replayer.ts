import type {
  PendingActionReplayer,
  PendingActionToReplay,
  ReplayOutcome,
} from '../../verification';
import type { Reactions } from './reactions';

// The replayer MOD-06's pending replay calls after a Black Badge approval (GAP-MOD07-19, closed by
// P-0776, TRX-551): registered with `postgresPendingReplay` in `main.ts`. It implements MOD-06's
// `PendingActionReplayer` itself (a type-only import), so the two cannot drift apart.

export const REPLAYED_REACTION_KINDS = ['like', 'somewhat'] as const;

const isReplayedKind = (kind: string): kind is (typeof REPLAYED_REACTION_KINDS)[number] =>
  (REPLAYED_REACTION_KINDS as readonly string[]).includes(kind);

/**
 * Runs a stored Like or Somewhat through the live reaction path, with `idempotencyKey` as its
 * client reaction id, so a retry after a crash returns the first outcome and writes nothing more.
 * `dropped` when the reaction can no longer apply (blocked pair, target gone, still not verified,
 * no target, a kind it does not replay); a transient error is thrown, so the action stays open.
 */
export const reactionReplayer = (reactions: Reactions): PendingActionReplayer => ({
  kinds: REPLAYED_REACTION_KINDS,
  async replay(action: PendingActionToReplay, { idempotencyKey, on }): Promise<ReplayOutcome> {
    if (!isReplayedKind(action.kind) || action.targetUserId === null) return 'dropped';
    return reactions.replayPending(
      {
        memberId: action.memberId,
        kind: action.kind,
        targetId: action.targetUserId,
        clientReactionId: idempotencyKey,
      },
      on,
    );
  },
});
