import type { ConversationClosedReason } from '@1minitman/db/schema';
import type { MemberFrame } from './member-events';

// The `conversation.closed` frames of a close, in the worker (MOD-09-WRK-02, P-0497; TRX-034,
// TRX-266). A copy of the API's rule (apps/api/src/modules/messaging/domain/close.ts,
// `closedFrames`), because the worker cannot import API code; both copies run the cases of
// `CLOSED_FRAME_CASES` (@1minitman/db/test-support), and GAP-MOD09-52 moves the rule to a shared
// package.

/**
 * One frame per member of the pair. A block is never told to the member blocked: the blocker's
 * frame says `blocked`, the other member's says `unmatched` (as on the D10 confirm, the chat
 * simply ends). Every other reason goes to both as it is.
 */
export const closedFrames = (
  pair: { userA: string; userB: string },
  reason: ConversationClosedReason,
  actorId: string,
): { userId: string; reason: ConversationClosedReason }[] =>
  [pair.userA, pair.userB].map((userId) => ({
    userId,
    reason: reason === 'blocked' && userId !== actorId ? 'unmatched' : reason,
  }));

/** The socket frames of one closed conversation, as `closedFrames` words them. */
export const conversationClosedFrames = (
  conversationId: string,
  pair: { userA: string; userB: string },
  reason: ConversationClosedReason,
  actorId: string,
): MemberFrame[] =>
  closedFrames(pair, reason, actorId).map((frame) => ({
    userId: frame.userId,
    type: 'conversation.closed',
    data: { conversation_id: conversationId, reason: frame.reason },
  }));
