import type { SEND_FAILURE_REASONS } from '@1minitman/contracts';
import { create } from 'zustand';
import type { AppError } from './errors';
import { useNetworkStore } from './network';
import { outbox as appOutbox, type Outbox, type OutboxItem } from './outbox';
import { threadCalls, type ThreadCalls } from './thread';

/**
 * ES6 and the chat outbox (MOD-08-MOB-04, P-0883; GAP-MOD08-10's board half ruled by the
 * coordinator, 23 Dec 2026). A text message written offline, or whose send lost the connection,
 * waits in the outbox and goes once when the phone is back, keeping its `client_msg_id` (the
 * server's replay check keeps it to one, rule 22). Nothing else is queued: photos and voice need
 * the network to upload, and a `safety_filter` refusal is never sent again by itself (rule 14).
 * A failed message shows why, by `send_failure_t`, with what the member can do: Try again (not
 * for `blocked` or `restricted`; after the wait for `rate_limited`) and always Delete.
 */

export type SendFailure = (typeof SEND_FAILURE_REASONS)[number];

/** The outbox kind of a chat message written offline. */
export const CHAT_MESSAGE_KIND = 'chat_message';

/**
 * Which ES6 state a refused send is. `conversation_not_live` is `blocked`: the API answers it for
 * a block too, and the member is never told which (TRX-257); the wording is the same for both.
 */
export const sendFailureOf = (error: AppError): SendFailure => {
  switch (error.reason) {
    case 'no_connection':
      return 'no_connection';
    case 'safety_filter':
      return 'safety_filter';
    case 'conversation_limit':
      return 'conversation_limit';
    case 'conversation_not_live':
      return 'blocked';
    case 'restricted':
      return 'restricted';
    case 'rate_limited':
      return 'rate_limited';
    default:
      return 'other';
  }
};

/** Whether Try again is offered for a failure (blocked and restricted cannot succeed). */
export const canTryAgain = (failure: SendFailure) =>
  failure !== 'blocked' && failure !== 'restricted';

export interface QueuedChatText {
  clientMsgId: string;
  body: string;
  replyTo: string | null;
  effectKey?: string | null;
}

/** A queued message the server then refused for good, until the member retries or deletes it. */
export interface DroppedChatMessage {
  conversationId: string;
  text: QueuedChatText;
  error: AppError | null;
}

interface ChatOutboxState {
  dropped: DroppedChatMessage[];
}

/** Messages the outbox dropped (refused, too old, faulty). Memory only; cleared at sign-out. */
export const useChatOutboxStore = create<ChatOutboxState>()(() => ({ dropped: [] }));

export const forgetDropped = (clientMsgId: string) =>
  useChatOutboxStore.setState((state) => ({
    dropped: state.dropped.filter((item) => item.text.clientMsgId !== clientMsgId),
  }));

/** Queues a text message (sent at once when online); null when it could not be kept. */
export const queueChatMessage = (
  conversationId: string,
  text: QueuedChatText,
  box: Outbox = appOutbox,
): OutboxItem | null => {
  const item = box.enqueue(
    CHAT_MESSAGE_KIND,
    {
      conversation: conversationId,
      body: text.body,
      reply: text.replyTo ?? '',
      effect: text.effectKey ?? '',
    },
    text.clientMsgId,
  );
  if (item && useNetworkStore.getState().online !== false) {
    void box.flush().catch(() => undefined);
  }
  return item;
};

/** One queued item as the text it carries. */
export const queuedText = (item: OutboxItem): QueuedChatText => ({
  clientMsgId: item.id,
  body: String(item.payload.body ?? ''),
  replyTo: item.payload.reply ? String(item.payload.reply) : null,
  effectKey: item.payload.effect ? String(item.payload.effect) : null,
});

/** The messages waiting for one conversation, oldest first. */
export const queuedChatMessages = (conversationId: string, box: Outbox = appOutbox) =>
  box
    .pending()
    .filter(
      (item) => item.kind === CHAT_MESSAGE_KIND && item.payload.conversation === conversationId,
    );

/** The outbox sender for chat messages written offline, registered by the app's providers. */
export const registerChatSender = (box: Outbox = appOutbox, calls: ThreadCalls = threadCalls) =>
  box.registerSender(CHAT_MESSAGE_KIND, {
    visible: true,
    send: async (item) => {
      const text = queuedText(item);
      await calls.send(String(item.payload.conversation), text);
    },
    onDropped: (item, _reason, error) =>
      useChatOutboxStore.setState((state) => ({
        dropped: [
          ...state.dropped.filter((other) => other.text.clientMsgId !== item.id),
          { conversationId: String(item.payload.conversation), text: queuedText(item), error },
        ],
      })),
  });
