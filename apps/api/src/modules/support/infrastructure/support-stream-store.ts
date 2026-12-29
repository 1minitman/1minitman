import type { Logger } from '../../../platform/logger';
import { ADMIN_SUPPORT_MESSAGE_NEW } from '@1minitman/contracts';
import type { SupportEventTicket, SupportStreamEvents } from '../application/stream-events';
import type { SupportStore } from './support-store';

// P-1202 (TRX-976; GAP-MOD14-61): a member's own message on the admin stream (see
// `../application/stream-events.ts`).

/**
 * The member's side (open, reply): after the store commits, the new message and the queue's
 * counts, for the ticket `ticketOf` finds (its channel and its member's country). A failed lookup is
 * logged and sends nothing; the member's request has already succeeded.
 */
export const withSupportStreamEvents = (
  store: SupportStore,
  events: SupportStreamEvents,
  ticketOf: (ticketId: string) => Promise<SupportEventTicket | null>,
  logger: Pick<Logger, 'warn'>,
): SupportStore => {
  const announce = async (ticketId: string, messageId: string) => {
    let ticket: SupportEventTicket | null = null;
    try {
      ticket = await ticketOf(ticketId);
    } catch (error) {
      logger.warn('support admin event not published', {
        type: ADMIN_SUPPORT_MESSAGE_NEW,
        error: error instanceof Error ? error.name : 'error',
      });
    }
    if (!ticket) return;
    await events.messageNew(ticket, messageId, 'member');
    await events.queueChanged(ticket);
  };
  return {
    ...store,
    async open(memberId, input) {
      const opened = await store.open(memberId, input);
      await announce(opened.ticket.id, opened.message.id);
      return opened;
    },
    async reply(memberId, ticketId, input) {
      const message = await store.reply(memberId, ticketId, input);
      await announce(ticketId, message.id);
      return message;
    },
  };
};
