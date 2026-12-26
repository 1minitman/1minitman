import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { ActionsStore, SettingsPatch } from './actions-ports';
import { participantView, READ_RECEIPTS_ENTITLEMENT } from './chat';
import type { ChatReader } from './chat-ports';
import type { PublishToUser } from './send-ports';
import { reactionAllowed } from '../domain/reactions';

// `POST /v1/conversations/{id}/read`, `PATCH /v1/conversations/{id}`, `PUT` and `DELETE
// /v1/messages/{id}/reaction` and `DELETE /v1/messages/{id}` (MOD-08-API-07, P-0451; rules 12 and
// 20; TRX-262). The read position and a delete go through migration 0087's definer functions; the
// settings and reactions are the member's own rows under 0071's and 0074's policies.

export interface ConversationActionsDeps {
  store: ActionsStore;
  reader: ChatReader;
  entitlements: EntitlementResolver;
  publish: PublishToUser;
  logger: Logger;
  /** `chat.reaction_set` as it stands now (P-0805): the owner's list, or null while not set. */
  reactionSet: () => Promise<unknown>;
}

export const createConversationActions = (deps: ConversationActionsDeps) => {
  const announce = async (to: string[], type: string, data: Record<string, unknown>) => {
    for (const userId of to) {
      try {
        await deps.publish(userId, { type, data });
      } catch (error) {
        // Best effort: the thread read is the fallback (TR §4.2).
        deps.logger.warn('conversation frame not published', {
          type,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  };

  const target = async (memberId: string, messageId: string, writing: boolean) => {
    const found = await deps.store.reactionTarget(memberId, messageId);
    // Rule 20 and Q4: blocked, not open, read-only, hidden or deleted reads as no such message.
    if (!found || (writing && !found.writable)) throw new ProblemError('not_found');
    return found;
  };

  return {
    /**
     * Rule 12: the position only moves forward. The other member is told only when they hold
     * `chat.read_receipts`, the reader sends receipts, it is not a request and the pair is not
     * blocked: what `read_watermark()` (0082) would show them.
     */
    async read(memberId: string, conversationId: string, messageId: string) {
      const context = await deps.store.readContext(memberId, conversationId);
      if (!context) throw new ProblemError('not_found');
      const marked = await deps.store.markRead(memberId, conversationId, messageId);
      if (!marked.ok) {
        if (marked.refusal === 'not_participant') throw new ProblemError('not_found');
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'last_read_message_id',
              code: 'invalid_format',
              message: 'No such message in this conversation.',
            },
          ],
        });
      }
      if (
        !marked.moved ||
        !context.readerSendsReceipts ||
        context.state === 'request' ||
        context.blocked
      ) {
        return;
      }
      const viewer = await deps.entitlements.resolve(context.otherUserId);
      if (viewer?.entitlements[READ_RECEIPTS_ENTITLEMENT] !== true) return;
      await announce([context.otherUserId], 'read.updated', {
        conversation_id: conversationId,
        user_id: memberId,
        last_read_message_id: marked.lastReadMessageId,
        last_read_at: marked.lastReadAt.toISOString(),
      });
    },

    /** The member's own mute, archive and receipts choice; last write wins. */
    async patch(memberId: string, conversationId: string, patch: SettingsPatch) {
      if (!(await deps.store.patchSettings(memberId, conversationId, patch))) {
        throw new ProblemError('not_found');
      }
      const participant = await deps.reader.participant(memberId, conversationId);
      if (!participant) throw new ProblemError('not_found');
      return participantView(participant);
    },

    /**
     * One emoji per member per message; a second PUT with another emoji replaces it. The same emoji
     * again is a replay (rule 22, P-0798): the original reaction, and nothing announced. The emoji
     * must be in `chat.reaction_set`, or while that is not set be a single emoji (P-0805): else 422.
     */
    async setReaction(memberId: string, messageId: string, emoji: string) {
      const found = await target(memberId, messageId, true);
      // P-0805 (GAP-MOD08-09): the owner's set once it is set; until then one emoji grapheme.
      if (!reactionAllowed(emoji, await deps.reactionSet())) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'emoji', code: 'not_allowed', message: 'This reaction is not available.' },
          ],
        });
      }
      const row = await deps.store.setReaction(memberId, found, emoji);
      if (!row.replayed) {
        await announce([found.otherUserId, memberId], 'message.reaction', {
          conversation_id: found.conversationId,
          message_id: found.messageId,
          user_id: memberId,
          emoji: row.emoji,
        });
      }
      return {
        message_id: row.messageId,
        user_id: row.userId,
        emoji: row.emoji,
        created_at: row.createdAt,
      };
    },

    /** Naturally idempotent: nothing removed, nothing announced. */
    async removeReaction(memberId: string, messageId: string) {
      const found = await target(memberId, messageId, false);
      if (!(await deps.store.removeReaction(memberId, found))) return;
      await announce([found.otherUserId, memberId], 'message.reaction', {
        conversation_id: found.conversationId,
        message_id: found.messageId,
        user_id: memberId,
        emoji: null,
      });
    },

    /**
     * The sender's delete; a repeat is a no-op. 404 also when the caller is not the sender. A
     * blocked pair, a closed conversation or one the caller hid answers 409
     * `conversation_not_live`, as a send does there, and announces nothing (P-1032, migration 0301).
     */
    async deleteMessage(memberId: string, messageId: string) {
      const deleted = await deps.store.deleteMessage(memberId, messageId);
      if (!deleted.ok) {
        throw new ProblemError(
          deleted.refusal === 'not_live' ? 'conversation_not_live' : 'not_found',
        );
      }
      if (!deleted.deleted) return;
      const other = await deps.store.otherMember(memberId, deleted.conversationId);
      await announce(other ? [other, memberId] : [memberId], 'message.deleted', {
        conversation_id: deleted.conversationId,
        message_id: messageId,
        deleted_at: deleted.deletedAt.toISOString(),
      });
    },
  };
};

export type ConversationActions = ReturnType<typeof createConversationActions>;
