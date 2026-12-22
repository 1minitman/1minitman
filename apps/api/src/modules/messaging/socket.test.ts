import { describe, expect, test } from 'bun:test';
import type { RecordMessageFailureInput } from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import type { ServerWebSocket } from 'bun';
import type { AccessTokenVerifier } from '../../platform/auth/member';
import { createLogger } from '../../platform/logger';
import { createMemoryConnectionRegistry } from '../../platform/realtime/connection-registry';
import {
  createWebSocketGateway,
  newSocketState,
  type SocketState,
} from '../../platform/realtime/gateway';
import { createMemoryRelay } from '../../platform/realtime/relay';
import {
  nullChatSigner,
  createMessageSender,
  messagingSocketEvents,
  registerMessagingSocketEvents,
  type ChatReader,
  type ConversationActions,
  type MessageSender,
  type MessagingSocketDeps,
  type SendStore,
  type SocketContext,
  type TypingStore,
} from './index';

// The chat's WebSocket events (MOD-08-API-10, P-0454; TRX-265): each event against fakes, the
// silent drops of typing, and the done-when: two gateway instances on one relay deliver
// `message.new` to the recipient's socket and to the sender's other socket.

const ME = '0190a8a4-0000-7000-8000-000000000701';
const ADA = '0190a8a4-0000-7000-8000-000000000702';
const CONV = '0190a8a4-0000-7000-8000-000000000703';
const MSG = '0190a8a4-0000-7000-8000-000000000704';
const CLIENT = '0190a8a4-0000-7000-8000-000000000705';
const T = '2026-12-12T11:00:00.000000Z';
const logger = createLogger('error');

type Call = [string, ...unknown[]];

const fakes = (
  over: {
    allowed?: boolean;
    peer?: string | null;
    started?: boolean;
    stopped?: boolean;
  } = {},
) => {
  const calls: Call[] = [];
  const typing: TypingStore = {
    typingPeer: (memberId, conversationId) => {
      calls.push(['peer', memberId, conversationId]);
      return Promise.resolve(over.peer === undefined ? ADA : over.peer);
    },
    start: () => {
      calls.push(['start']);
      return Promise.resolve(over.started ?? true);
    },
    stop: () => {
      calls.push(['stop']);
      return Promise.resolve(over.stopped ?? true);
    },
  };
  const deps: MessagingSocketDeps = {
    sender: {
      send: (memberId, conversationId, request, locale) => {
        calls.push(['send', memberId, conversationId, request, locale]);
        return Promise.resolve({ message: { id: MSG }, replayed: false } as never);
      },
    } as MessageSender,
    actions: {
      read: (memberId, conversationId, messageId) => {
        calls.push(['read', memberId, conversationId, messageId]);
        return Promise.resolve();
      },
    } as ConversationActions,
    openIntro: (memberId, sessionId) => {
      calls.push(['intro', memberId, sessionId]);
      return Promise.resolve();
    },
    typing,
    typingAllowed: () => Promise.resolve(over.allowed ?? true),
    localeOf: () => Promise.resolve('yo'),
  };
  const context: SocketContext = {
    principal: { memberId: ME },
    reply: (type, data) => calls.push(['reply', type, data]),
    publishToUser: (userId, frame) => {
      calls.push(['publish', userId, frame]);
      return Promise.resolve();
    },
  };
  return { events: messagingSocketEvents(deps), context, calls };
};

describe('the chat socket events', () => {
  test('TRX-267: read.mark and intro.open carry chat.actions to the gateway; the others none', () => {
    const { events } = fakes();
    const policies = Object.fromEntries(
      Object.values(events).map((e) => [e.type, 'rateLimitPolicy' in e ? e.rateLimitPolicy : null]),
    );
    expect(policies).toEqual({
      'message.send': null,
      'read.mark': 'chat.actions',
      'intro.open': 'chat.actions',
      'typing.start': null,
      'typing.stop': null,
    });
    const registered: { type: string; rateLimitPolicy?: string }[] = [];
    registerMessagingSocketEvents(
      { register: (definition) => void registered.push(definition) },
      fakes() as unknown as MessagingSocketDeps,
    );
    expect(registered.filter((d) => d.rateLimitPolicy).map((d) => d.type)).toEqual([
      'read.mark',
      'intro.open',
    ]);
  });

  test('message.send: the REST service with the member’s stored locale; message.new is the acknowledgement', async () => {
    const { events, context, calls } = fakes();
    await events['message.send'].handle(context, {
      conversation_id: CONV,
      client_msg_id: CLIENT,
      kind: 'text',
      body: 'hi',
    });
    expect(calls).toEqual([
      ['send', ME, CONV, { client_msg_id: CLIENT, kind: 'text', body: 'hi' }, 'yo'],
      ['reply', 'message.new', { message: { id: MSG } }],
    ]);
  });

  test('read.mark and intro.open run their REST services', async () => {
    const { events, context, calls } = fakes();
    await events['read.mark'].handle(context, { conversation_id: CONV, last_read_message_id: MSG });
    await events['intro.open'].handle(context, { intro_session_id: CONV });
    expect(calls).toEqual([
      ['read', ME, CONV, MSG],
      ['intro', ME, CONV],
    ]);
  });

  test('typing.start: a new line is told to the other member; a refresh, a refusal or the cap tells nobody', async () => {
    const shown = fakes();
    await shown.events['typing.start'].handle(shown.context, { conversation_id: CONV });
    expect(shown.calls.at(-1)).toEqual([
      'publish',
      ADA,
      { type: 'typing', data: { conversation_id: CONV, user_id: ME, typing: true } },
    ]);
    for (const over of [{ allowed: false }, { peer: null }, { started: false }]) {
      const { events, context, calls } = fakes(over);
      await events['typing.start'].handle(context, { conversation_id: CONV });
      expect(calls.filter((c) => c[0] === 'publish' || c[0] === 'reply')).toEqual([]);
    }
    // Over the cap nothing is even checked; a refused member writes no key.
    const capped = fakes({ allowed: false });
    await capped.events['typing.start'].handle(capped.context, { conversation_id: CONV });
    expect(capped.calls).toEqual([]);
    const refused = fakes({ peer: null });
    await refused.events['typing.start'].handle(refused.context, { conversation_id: CONV });
    expect(refused.calls.some((c) => c[0] === 'start')).toBe(false);
  });

  test('typing.stop: false to the other member when a line was on; otherwise nobody', async () => {
    const shown = fakes();
    await shown.events['typing.stop'].handle(shown.context, { conversation_id: CONV });
    expect(shown.calls.at(-1)).toEqual([
      'publish',
      ADA,
      { type: 'typing', data: { conversation_id: CONV, user_id: ME, typing: false } },
    ]);
    for (const over of [{ allowed: false }, { stopped: false }, { peer: null }]) {
      const { events, context, calls } = fakes(over);
      await events['typing.stop'].handle(context, { conversation_id: CONV });
      expect(calls.filter((c) => c[0] === 'publish')).toEqual([]);
    }
  });
});

describe('two gateway instances on one relay (the done-when)', () => {
  const tokens: AccessTokenVerifier = {
    verify: (token) => {
      const [, memberId] = token.split(':');
      return Promise.resolve(
        memberId
          ? {
              memberId,
              sessionId: `s-${token}`,
              clientKind: 'app',
              expiresAt: new Date(Date.now() + 900_000),
            }
          : null,
      );
    },
  };
  const instance = (relay: ReturnType<typeof createMemoryRelay>) =>
    createWebSocketGateway({
      tokens,
      denyList: { isDenied: () => Promise.resolve(false) },
      relay,
      registry: createMemoryConnectionRegistry().registry,
      logger,
    });
  const connect = (gateway: ReturnType<typeof instance>) => {
    const sent: { type: string; id?: string; data: Record<string, unknown> }[] = [];
    const ws = {
      data: newSocketState(),
      readyState: 1,
      send: (text: string) => sent.push(JSON.parse(text) as (typeof sent)[number]),
      close: () => {},
      getBufferedAmount: () => 0,
    };
    const bun = ws as unknown as ServerWebSocket<SocketState>;
    void gateway.websocket.open?.(bun);
    const settle = async () => {
      await ws.data.queue;
      await Bun.sleep(5);
      await ws.data.queue;
    };
    return {
      sent,
      settle,
      frame: async (frame: Record<string, unknown>) => {
        void gateway.websocket.message?.(bun, JSON.stringify(frame));
        await settle();
      },
    };
  };

  test('a message.send on instance A reaches Ada on B and my other socket on B; my socket on A gets the acknowledgement', async () => {
    const relay = createMemoryRelay(logger);
    const a = instance(relay);
    const b = instance(relay);
    const store: SendStore = {
      context: () =>
        Promise.resolve({ otherUserId: ADA, messageCount: 0, maxChars: 2000, earlyCount: 20 }),
      send: () =>
        Promise.resolve({ ok: true, replayed: false, messageId: MSG, createdAt: new Date(T) }),
      voiceTranscript: () => Promise.resolve(null),
      mediaNotReady: () => Promise.resolve(false),
      recordFailure: (_m: string, _i: RecordMessageFailureInput) => Promise.resolve(),
    };
    const reader = {
      message: () =>
        Promise.resolve({
          id: MSG,
          conversationId: CONV,
          senderId: ME,
          kind: 'text',
          body: 'over the wire',
          replyToId: null,
          effectKey: null,
          meetupId: null,
          safetyVerdict: 'clean',
          safetyFlags: [],
          createdAt: T,
          cursorKey: '1',
          deletedAt: null,
          attachments: [],
          reactions: [],
        }),
    } as unknown as ChatReader;
    const entitlements: EntitlementResolver = {
      resolve: () =>
        Promise.resolve({
          entitlements: { 'chat.full': true, 'chat.open_conversations': null },
        } as never),
    };
    // The sender publishes through instance A, as the API process that handled the frame does.
    const sender = createMessageSender({
      store,
      reader,
      signer: nullChatSigner,
      entitlements,
      abuse: { evaluate: () => Promise.resolve({ matches: [], blocked: false }) },
      limit: () => Promise.resolve({ outcome: 'allowed' }),
      publish: (userId, frame) => a.publishToUser(userId, frame as never),
      logger,
    });
    const typing: TypingStore = {
      typingPeer: () => Promise.resolve(ADA),
      start: () => Promise.resolve(true),
      stop: () => Promise.resolve(true),
    };
    for (const gateway of [a, b]) {
      registerMessagingSocketEvents(gateway, {
        sender,
        actions: {} as ConversationActions,
        openIntro: () => Promise.resolve(),
        typing,
        typingAllowed: () => Promise.resolve(true),
        localeOf: () => Promise.resolve('en'),
      });
    }
    const mine = connect(a);
    const mineElsewhere = connect(b);
    const ada = connect(b);
    await mine.frame({ type: 'auth', id: 'x', data: { token: `tok:${ME}` } });
    await mineElsewhere.frame({ type: 'auth', id: 'y', data: { token: `tok:${ME}` } });
    await ada.frame({ type: 'auth', id: 'z', data: { token: `tok:${ADA}` } });
    await mine.frame({
      type: 'message.send',
      id: 'send-1',
      data: { conversation_id: CONV, client_msg_id: CLIENT, kind: 'text', body: 'over the wire' },
    });
    await Promise.all([mineElsewhere.settle(), ada.settle()]);
    const news = (sent: typeof mine.sent) =>
      sent
        .filter((f) => f.type === 'message.new')
        .map((f) => [f.id ?? null, (f.data.message as { id: string }).id]);
    expect(news(ada.sent)).toEqual([[null, MSG]]);
    expect(news(mineElsewhere.sent)).toEqual([[null, MSG]]);
    // The sending socket: the relayed frame, and the acknowledgement carrying its frame id.
    expect(news(mine.sent)).toContainEqual(['send-1', MSG]);
    // Typing on A reaches Ada's socket on B through her own channel, and nobody else.
    await mine.frame({ type: 'typing.start', data: { conversation_id: CONV } });
    await ada.settle();
    const typed = (sent: typeof mine.sent) => sent.filter((f) => f.type === 'typing');
    expect(typed(ada.sent).map((f) => f.data)).toEqual([
      { conversation_id: CONV, user_id: ME, typing: true },
    ]);
    expect(typed(mineElsewhere.sent)).toEqual([]);
  });
});
