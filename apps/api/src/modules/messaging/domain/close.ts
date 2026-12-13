import type { ConversationClosedReason } from '@1minitman/db/schema';

// The `conversation.closed` frames of a close (MOD-08-API-09, P-0453, TRX-266; TRX-034).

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
