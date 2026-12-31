import type { ConversationClosedReason } from './schema/messaging';

// The `conversation.closed` frame rule (MOD-08-API-09, P-0453, TRX-266; TRX-034), shared by the API
// (MOD-08's close path) and the worker (MOD-09-WRK-02's `blocks.finalize`, P-0497). One pure
// function both import, so the two cannot drift (GAP-MOD09-52, P-1371); its cases are
// `CLOSED_FRAME_CASES` (`@1minitman/db/test-support`).

export interface ClosedFrame {
  userId: string;
  reason: ConversationClosedReason;
}

/**
 * One frame per member of the pair. A block is never told to the member blocked: the blocker's
 * frame says `blocked`, the other member's says `unmatched` (as on the D10 confirm, the chat
 * simply ends). Every other reason goes to both as it is.
 */
export const closedFrames = (
  pair: { userA: string; userB: string },
  reason: ConversationClosedReason,
  actorId: string,
): ClosedFrame[] =>
  [pair.userA, pair.userB].map((userId) => ({
    userId,
    reason: reason === 'blocked' && userId !== actorId ? 'unmatched' : reason,
  }));
