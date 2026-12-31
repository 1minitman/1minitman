import { closedFrames } from '@1minitman/db';
import type { ConversationClosedReason } from '@1minitman/db/schema';
import type { MemberFrame } from './member-events';

// The `conversation.closed` frames of a close, in the worker (MOD-09-WRK-02, P-0497; TRX-034,
// TRX-266). The rule itself, `closedFrames`, is the API's too: one function in @1minitman/db
// (GAP-MOD09-52, P-1371); only the socket framing is the worker's.

export { closedFrames };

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
