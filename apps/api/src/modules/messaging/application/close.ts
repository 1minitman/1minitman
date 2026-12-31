import {
  closedFrames,
  type CloseConversationInput,
  type CloseConversationResult,
} from '@1minitman/db';
import type { ConversationClosedReason } from '@1minitman/db/schema';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { CloseStore } from './close-ports';
import type { PublishToUser } from './send-ports';

// `POST /v1/matches/{id}/unmatch` and the `closeConversation` service (MOD-08-API-09, P-0453,
// TRX-266; rule 19). Every close goes through migration 0091's close_conversation_core(): the
// conversation is closed with its reason, hidden for both members and both slots are released.
// Then `conversation.closed` goes to both members; a block is never told to the member blocked
// (closedFrames, shared with the worker in @1minitman/db: GAP-MOD09-52, P-1371).
//
// For MOD-09 (MOD-09-API-03, block): `closeConversation({ conversationId, reason: 'blocked',
// actorId })` in the blocker's context once the block row is written. Inside the block's undo
// window the conversation is only hidden and no frame is sent (`closed` false); the close and the
// frames come from the deferred close after `undo_until` (MOD-09-WRK-02, calling
// close_conversation() as the worker). A caller that runs the close in its own transaction uses
// `closeConversation()` from `@1minitman/db` there and `announceClosed()` after the commit.

export interface ConversationCloserDeps {
  store: CloseStore;
  publish: PublishToUser;
  logger: Logger;
}

export const createConversationCloser = (deps: ConversationCloserDeps) => {
  /** Best effort: the chat list is the fallback (TR §4.2). */
  const announceClosed = async (
    conversation: { id: string; userA: string; userB: string },
    reason: ConversationClosedReason,
    actorId: string,
  ): Promise<void> => {
    for (const frame of closedFrames(conversation, reason, actorId)) {
      try {
        await deps.publish(frame.userId, {
          type: 'conversation.closed',
          data: { conversation_id: conversation.id, reason: frame.reason },
        });
      } catch (error) {
        deps.logger.warn('close frame not published', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  };

  return {
    announceClosed,

    /** D10 unmatch (rule 19): 404 when the member is not one of the pair. */
    async unmatch(memberId: string, matchId: string): Promise<void> {
      const outcome = await deps.store.unmatch(memberId, matchId);
      if (!outcome.ok) throw new ProblemError('not_found');
      for (const conversation of outcome.closed) {
        await announceClosed(conversation, 'unmatched', memberId);
      }
    },

    /** The service MOD-09 calls: closes (or, inside a block's undo window, hides) and announces. */
    async closeConversation(input: CloseConversationInput): Promise<CloseConversationResult> {
      const result = await deps.store.close(input);
      if (result.ok && result.closed) {
        await announceClosed(
          { id: input.conversationId, userA: result.userA, userB: result.userB },
          input.reason,
          input.actorId,
        );
      }
      return result;
    },
  };
};
export type ConversationCloser = ReturnType<typeof createConversationCloser>;
