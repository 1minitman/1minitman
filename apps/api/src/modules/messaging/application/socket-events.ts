import {
  INTRO_OPEN_EVENT,
  IntroOpenDataSchema,
  MESSAGE_NEW_EVENT,
  MESSAGE_SEND_EVENT,
  MessageSendDataSchema,
  READ_MARK_EVENT,
  ReadMarkDataSchema,
  TYPING_EVENT,
  TYPING_START_EVENT,
  TYPING_STOP_EVENT,
  TypingChangeDataSchema,
} from '@1minitman/contracts';
import type { ConversationActions } from './actions';
import type { MessageSender } from './send';
import type { LocaleOf, TypingAllowance, TypingStore } from './socket-ports';

// The chat's client-to-server WebSocket events (MOD-08-API-10, P-0454; plan §4.2; TRX-265). Each
// runs the same service as its REST route, as the member, so every frame re-checks participation
// and the block at the moment it is handled; nothing joins a conversation channel (Q1: every frame
// goes to the members' own channels after the check). Nothing here logs a frame's data.

/** The gateway's view of a handler, kept structural so this layer needs no platform import. */
export interface SocketContext {
  principal: { memberId: string };
  reply(type: string, data: unknown): void;
  publishToUser(
    userId: string,
    frame: { type: string; data: Record<string, unknown> },
  ): Promise<unknown>;
}

export interface MessagingSocketDeps {
  sender: MessageSender;
  actions: ConversationActions;
  /** `intro.open`: the intro service's open (MOD-08-API-03). */
  openIntro: (memberId: string, sessionId: string) => Promise<unknown>;
  typing: TypingStore;
  typingAllowed: TypingAllowance;
  localeOf: LocaleOf;
}

/** TRX-267 (P-0472): read marking and intro open, on REST and the socket alike. */
export const CHAT_ACTIONS_POLICY = 'chat.actions';

export const messagingSocketEvents = (deps: MessagingSocketDeps) => ({
  /**
   * Same checks, idempotency and failure rows as `POST /v1/conversations/{id}/messages`. The sending
   * socket gets `message.new` as its acknowledgement, with the client's frame id, a replay
   * included (Q4); both members' channels get it from the service when it is new.
   */
  [MESSAGE_SEND_EVENT]: {
    type: MESSAGE_SEND_EVENT,
    schema: MessageSendDataSchema,
    handle: async (context: SocketContext, data: typeof MessageSendDataSchema._output) => {
      const { conversation_id: conversationId, ...request } = data;
      const memberId = context.principal.memberId;
      const sent = await deps.sender.send(
        memberId,
        conversationId,
        request,
        await deps.localeOf(memberId),
      );
      context.reply(MESSAGE_NEW_EVENT, { message: sent.message });
    },
  },

  /** Same as `POST /v1/conversations/{id}/read`; `read.updated` follows rule 12. */
  [READ_MARK_EVENT]: {
    type: READ_MARK_EVENT,
    schema: ReadMarkDataSchema,
    rateLimitPolicy: CHAT_ACTIONS_POLICY,
    handle: (context: SocketContext, data: typeof ReadMarkDataSchema._output) =>
      deps.actions.read(
        context.principal.memberId,
        data.conversation_id,
        data.last_read_message_id,
      ),
  },

  /** Same as `POST /v1/intros/{id}/open`; its frames go out from the intro service. */
  [INTRO_OPEN_EVENT]: {
    type: INTRO_OPEN_EVENT,
    schema: IntroOpenDataSchema,
    rateLimitPolicy: CHAT_ACTIONS_POLICY,
    handle: async (context: SocketContext, data: typeof IntroOpenDataSchema._output) => {
      await deps.openIntro(context.principal.memberId, data.intro_session_id);
    },
  },

  /**
   * The typing line. Over `chat.typing` the frame is dropped silently; so is one the member may not
   * send (not in the conversation, not open, a request, a block): typing never reveals any of it.
   * A refresh within 6 s publishes nothing; the client clears the line after 6 s (Q3).
   */
  [TYPING_START_EVENT]: {
    type: TYPING_START_EVENT,
    schema: TypingChangeDataSchema,
    handle: async (context: SocketContext, data: typeof TypingChangeDataSchema._output) => {
      const memberId = context.principal.memberId;
      if (!(await deps.typingAllowed(memberId))) return;
      const peer = await deps.typing.typingPeer(memberId, data.conversation_id);
      if (!peer) return;
      if (!(await deps.typing.start(data.conversation_id, memberId))) return;
      await context.publishToUser(peer, {
        type: TYPING_EVENT,
        data: { conversation_id: data.conversation_id, user_id: memberId, typing: true },
      });
    },
  },

  [TYPING_STOP_EVENT]: {
    type: TYPING_STOP_EVENT,
    schema: TypingChangeDataSchema,
    handle: async (context: SocketContext, data: typeof TypingChangeDataSchema._output) => {
      const memberId = context.principal.memberId;
      if (!(await deps.typingAllowed(memberId))) return;
      if (!(await deps.typing.stop(data.conversation_id, memberId))) return;
      const peer = await deps.typing.typingPeer(memberId, data.conversation_id);
      if (!peer) return;
      await context.publishToUser(peer, {
        type: TYPING_EVENT,
        data: { conversation_id: data.conversation_id, user_id: memberId, typing: false },
      });
    },
  },
});
