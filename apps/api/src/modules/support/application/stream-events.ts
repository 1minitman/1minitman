import {
  ADMIN_QUEUE_COUNTS,
  ADMIN_SUPPORT_MESSAGE_NEW,
  ADMIN_SUPPORT_QUEUE,
  ADMIN_SUPPORT_TICKET_ASSIGNED,
  AdminQueueCountsDataSchema,
  AdminSupportMessageNewDataSchema,
  AdminSupportTicketAssignedDataSchema,
  type AdminSupportMessageNewData,
} from '@1minitman/contracts';
import type { Logger } from '../../../platform/logger';
import type { AdminStreamHub } from '../../../platform/realtime/sse-hub';
import { ticketPermission } from '../domain/safety-visibility';

// MOD-14 admin real-time (plan §4.2; P-1202, TRX-976; GAP-MOD14-26, GAP-MOD14-61): the staff
// inbox's `support.message.new`, `support.ticket.assigned` and `queue.counts` on the admin stream,
// so the console refetches instead of polling. Each goes to every admin holding the ticket's
// permission (`ticketPermission`: `support.tickets`, or `cases.read` on channel `safety`), so an
// internal note reaches only those who may read the ticket. Scoped by the ticket as the inbox rule
// reads it (P-1236, TRX-1010): the member's country (a contact's ticket has none) and the
// assignee, so a scoped holder receives what their inbox shows (`ticketStreamVisible`). Ids and
// states only.
// Sent after commit; a failed publish is logged without the ticket's text and never fails the
// request.

/** What an event needs to know about its ticket. */
export interface SupportEventTicket {
  id: string;
  channel: string;
  /** The member's country; null for a contact's ticket. */
  country: string | null;
  /** Who the ticket is assigned to now, for an `own` grant (P-1236); null when nobody. */
  assignedAdminId: string | null;
}

export interface SupportStreamEvents {
  messageNew(
    ticket: SupportEventTicket,
    messageId: string,
    kind: AdminSupportMessageNewData['kind'],
  ): Promise<void>;
  ticketAssigned(ticket: SupportEventTicket, assigneeAdminId: string | null): Promise<void>;
  /** A ticket opened, or its status changed: the support queue's counts moved. */
  queueChanged(ticket: SupportEventTicket): Promise<void>;
}

/** Nothing sent: the default where no admin stream is wired (tests, tools). */
export const noSupportStreamEvents: SupportStreamEvents = {
  messageNew: () => Promise.resolve(),
  ticketAssigned: () => Promise.resolve(),
  queueChanged: () => Promise.resolve(),
};

export const supportStreamEvents = (
  hub: Pick<AdminStreamHub, 'publishToAll'>,
  logger: Pick<Logger, 'warn'>,
): SupportStreamEvents => {
  const send = async (type: string, data: unknown, ticket: SupportEventTicket) => {
    try {
      await hub.publishToAll({
        type,
        data,
        permission: ticketPermission(ticket.channel),
        scope: {
          rule: 'tickets',
          ...(ticket.country ? { country: ticket.country } : {}),
          ...(ticket.assignedAdminId ? { owner: ticket.assignedAdminId } : {}),
        },
      });
    } catch (error) {
      logger.warn('support admin event not published', {
        type,
        error: error instanceof Error ? error.name : 'error',
      });
    }
  };
  return {
    messageNew: (ticket, messageId, kind) =>
      send(
        ADMIN_SUPPORT_MESSAGE_NEW,
        AdminSupportMessageNewDataSchema.parse({
          ticket_id: ticket.id,
          message_id: messageId,
          kind,
        }),
        ticket,
      ),
    ticketAssigned: (ticket, assigneeAdminId) =>
      send(
        ADMIN_SUPPORT_TICKET_ASSIGNED,
        AdminSupportTicketAssignedDataSchema.parse({
          ticket_id: ticket.id,
          assignee_admin_id: assigneeAdminId,
        }),
        ticket,
      ),
    queueChanged: (ticket) =>
      send(
        ADMIN_QUEUE_COUNTS,
        AdminQueueCountsDataSchema.parse({ queue: ADMIN_SUPPORT_QUEUE }),
        ticket,
      ),
  };
};
