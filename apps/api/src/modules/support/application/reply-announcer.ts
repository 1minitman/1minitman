import { SUPPORT_MESSAGE_NEW_EVENT } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import type { NotificationOutbox } from '../../notifications';
import type { Logger } from '../../../platform/logger';

// The member side of an agent's reply (MOD-14-API-02, P-0544; plan §4.2; TRX-329), for the admin
// reply route of MOD-14-API-03 to call. Never for an internal note (rule 5): the caller passes only
// agent messages, and nothing here carries message text.
//
// * N30 (coordinator, 15 Dec 2026, (a); GAP-MOD14-23): an outbox row is always written in the
//   reply's transaction, collapsed per ticket, since no member presence tells whether a socket is
//   live; `notifications.deliver` cannot yet skip a row the member has since read.
// * `support.message.new` on the member's channel after commit; a failed publish is logged without
//   the ticket's text and never fails the reply.

export interface AgentReply {
  memberId: string;
  ticketId: string;
  messageId: string;
  /** The agent's support-facing name only (rule 7). */
  agentDisplayName: string | null;
  createdAt: string;
}

export interface SupportReplyAnnouncer {
  /** In the reply's transaction: the collapsed N30 row. */
  inTransaction(tx: Tx, reply: AgentReply): Promise<void>;
  /** After commit: the member's live clients refetch. */
  afterCommit(reply: AgentReply): Promise<void>;
}

/** One N30 per ticket waiting at a time (`collapse_key`). */
export const n30CollapseKey = (ticketId: string) => `support.reply:${ticketId}`;

export const createSupportReplyAnnouncer = (deps: {
  outbox: NotificationOutbox;
  publish: (memberId: string, frame: { type: string; data: unknown }) => Promise<unknown>;
  logger: Logger;
}): SupportReplyAnnouncer => ({
  async inTransaction(tx, reply) {
    await deps.outbox.enqueue(tx, {
      templateCode: 'N30',
      recipient: { kind: 'member', userId: reply.memberId },
      params: { ticket_id: reply.ticketId },
      collapseKey: n30CollapseKey(reply.ticketId),
    });
  },
  async afterCommit(reply) {
    try {
      await deps.publish(reply.memberId, {
        type: SUPPORT_MESSAGE_NEW_EVENT,
        data: {
          ticket_id: reply.ticketId,
          message_id: reply.messageId,
          agent_display_name: reply.agentDisplayName,
          created_at: reply.createdAt,
        },
      });
    } catch (error) {
      deps.logger.warn('support.message.new not published', {
        ticket: reply.ticketId,
        error: error instanceof Error ? error.name : 'error',
      });
    }
  },
});
