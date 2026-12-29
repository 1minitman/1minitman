import {
  SupportMessagePageSchema,
  SupportMessageSchema,
  SupportTicketCreatedSchema,
  SupportTicketPageSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { create } from 'zustand';
import { api, parseResponse } from './api';
import { isAppError, type AppError } from './errors';
import { useNetworkStore } from './network';
import { outbox as appOutbox, type Outbox, type OutboxItem } from './outbox';

/**
 * H1B chat with support (MOD-14-MOB-03, P-0878): the member's in-app chat ticket and its
 * messages. A message goes through the outbox, so it is sent once, offline too: the outbox item's
 * id is the write's `client_id` (a repeat answers the original). The API puts a message on the
 * member's open chat ticket, or opens one (`reused`); a closed ticket answers 409 `ticket_closed`,
 * and the message then opens a new ticket with the same id (the refused write stored nothing). An
 * agent's reply arrives as `support.message.new` (no text: the messages are read again).
 */

export type SupportTicket = z.infer<typeof SupportTicketPageSchema>['items'][number];
export type SupportMessage = z.infer<typeof SupportMessageSchema>;
export type SupportMessagePage = z.infer<typeof SupportMessagePageSchema>;

export const SUPPORT_KEY = ['support'] as const;
export const SUPPORT_TICKETS_KEY = [...SUPPORT_KEY, 'tickets'] as const;
export const supportMessagesKey = (ticketId: string) =>
  [...SUPPORT_KEY, 'messages', ticketId] as const;

/** The outbox kind of a message to support. */
export const SUPPORT_MESSAGE_KIND = 'support_message';
/** `support_messages.body` 1–4,000 (the contract's bound). */
export const SUPPORT_MESSAGE_MAX = 4000;

type Init = {
  params?: { path?: Record<string, string>; query?: Record<string, string> };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface SupportClient {
  GET: Call;
  POST: Call;
}

export interface SupportCalls {
  tickets: () => Promise<SupportTicket[]>;
  messages: (ticketId: string, cursor?: string | null) => Promise<SupportMessagePage>;
  /**
   * `POST /v1/support/tickets`: onto the open chat ticket, or a new one. A chat opened from a help
   * article (H1A "No → Chat with us", P-1193) names it (`help_article_id`).
   */
  open: (
    clientId: string,
    body: string,
    helpArticleId?: string,
  ) => Promise<{ ticket: SupportTicket; reused: boolean }>;
  /** `POST /v1/support/tickets/{id}/messages`: a solved ticket reopens; a closed one is 409. */
  reply: (ticketId: string, clientId: string, body: string) => Promise<SupportMessage>;
  read: (ticketId: string) => Promise<void>;
}

const ticket = (ticketId: string) => ({ path: { id: ticketId } });

export const createSupportCalls = (client: SupportClient): SupportCalls => ({
  tickets: async () =>
    parseResponse(SupportTicketPageSchema, (await client.GET('/v1/support/tickets')).data).items,
  messages: async (ticketId, cursor) =>
    parseResponse(
      SupportMessagePageSchema,
      (
        await client.GET('/v1/support/tickets/{id}/messages', {
          params: { ...ticket(ticketId), ...(cursor ? { query: { cursor } } : {}) },
        })
      ).data,
    ),
  open: async (clientId, body, helpArticleId) => {
    const made = parseResponse(
      SupportTicketCreatedSchema,
      (
        await client.POST('/v1/support/tickets', {
          body: {
            client_id: clientId,
            body,
            ...(helpArticleId ? { help_article_id: helpArticleId } : {}),
          },
        })
      ).data,
    );
    return { ticket: made.ticket, reused: made.reused };
  },
  reply: async (ticketId, clientId, body) =>
    parseResponse(
      SupportMessageSchema,
      (
        await client.POST('/v1/support/tickets/{id}/messages', {
          params: ticket(ticketId),
          body: { client_id: clientId, body },
        })
      ).data,
    ),
  read: async (ticketId) => {
    await client.POST('/v1/support/tickets/{id}/read', { params: ticket(ticketId) });
  },
});

export const supportCalls = createSupportCalls(api as unknown as SupportClient);

/** The chat H1B shows: the newest in-app chat ticket that is not closed (newest first already). */
export const chatTicket = (tickets: readonly SupportTicket[] | undefined) =>
  tickets?.find((item) => item.channel === 'in_app_chat' && item.status !== 'closed') ?? null;

/** A message the server refused for good: shown as not sent, with Retry and Delete. */
export interface RefusedMessage {
  id: string;
  body: string;
  error: AppError | null;
}

interface SupportOutboxState {
  refused: RefusedMessage[];
}

/** Messages the outbox dropped (refused, too old, faulty), until the member retries or deletes. */
export const useSupportOutboxStore = create<SupportOutboxState>()(() => ({ refused: [] }));

/**
 * Queues a message (sent at once when online); null when there is no member to send it as. A first
 * message (no ticket yet) from a help article carries the article's id (P-1193).
 */
export const queueSupportMessage = (
  ticketId: string | null,
  body: string,
  box: Outbox = appOutbox,
  helpArticleId: string | null = null,
): OutboxItem | null => {
  const item = box.enqueue(SUPPORT_MESSAGE_KIND, {
    ticket: ticketId ?? '',
    body: body.trim(),
    ...(!ticketId && helpArticleId ? { article: helpArticleId } : {}),
  });
  if (item && useNetworkStore.getState().online !== false) {
    void box.flush().catch(() => undefined);
  }
  return item;
};

/** The queued messages to support, oldest first. */
export const queuedSupportMessages = (box: Outbox = appOutbox) =>
  box.pending().filter((item) => item.kind === SUPPORT_MESSAGE_KIND);

/** The outbox sender for messages to support, registered by the app's providers. */
export const registerSupportSender = (
  box: Outbox = appOutbox,
  calls: SupportCalls = supportCalls,
) =>
  box.registerSender(SUPPORT_MESSAGE_KIND, {
    visible: true,
    send: async (item) => {
      const ticketId = String(item.payload.ticket ?? '');
      const body = String(item.payload.body ?? '');
      if (!ticketId) {
        const article = typeof item.payload.article === 'string' ? item.payload.article : '';
        await (article ? calls.open(item.id, body, article) : calls.open(item.id, body));
        return;
      }
      try {
        await calls.reply(ticketId, item.id, body);
      } catch (error) {
        // The ticket closed meanwhile: the message opens a new one (the refusal stored nothing).
        if (isAppError(error) && error.reason === 'ticket_closed') {
          await calls.open(item.id, body);
          return;
        }
        throw error;
      }
    },
    onDropped: (item, _reason, error) =>
      useSupportOutboxStore.setState((state) => ({
        refused: [
          ...state.refused.filter((other) => other.id !== item.id),
          { id: item.id, body: String(item.payload.body ?? ''), error },
        ],
      })),
  });
