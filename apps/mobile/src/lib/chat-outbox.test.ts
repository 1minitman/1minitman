import { createMMKV } from 'react-native-mmkv';
import {
  CHAT_MESSAGE_KIND,
  canTryAgain,
  forgetDropped,
  queueChatMessage,
  queuedChatMessages,
  registerChatSender,
  sendFailureOf,
  useChatOutboxStore,
} from './chat-outbox';
import { AppError } from './errors';
import { useNetworkStore } from './network';
import { createOutbox } from './outbox';
import { createKv } from './storage/kv';
import type { ThreadCalls } from './thread';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// ES6 and the chat outbox (P-0883).
const CID = '0190f0f0-0000-7000-8000-00000000c001';
const OTHER_CID = '0190f0f0-0000-7000-8000-00000000c002';
const KEY = '0190f0f0-0000-7000-8000-000000000101';
const box = () => {
  const made = createOutbox({ storage: createKv(createMMKV({ id: `chat-${Math.random()}` })) });
  made.setMember('0190f0f0-0000-7000-8000-0000000000m1');
  return made;
};
const problem = (reason: string, status: number | null) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: status === null ? 'backoff' : 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

beforeEach(() => {
  useNetworkStore.setState({ online: false });
  useChatOutboxStore.setState({ dropped: [] });
});

test('each refusal is its ES6 state; blocked and restricted have no Try again', () => {
  expect(sendFailureOf(problem('no_connection', null))).toBe('no_connection');
  expect(sendFailureOf(problem('safety_filter', 422))).toBe('safety_filter');
  expect(sendFailureOf(problem('conversation_limit', 403))).toBe('conversation_limit');
  // A block answers conversation_not_live, never named (TRX-257).
  expect(sendFailureOf(problem('conversation_not_live', 409))).toBe('blocked');
  expect(sendFailureOf(problem('restricted', 403))).toBe('restricted');
  expect(sendFailureOf(problem('rate_limited', 429))).toBe('rate_limited');
  expect(sendFailureOf(problem('internal', 500))).toBe('other');
  expect(canTryAgain('blocked')).toBe(false);
  expect(canTryAgain('restricted')).toBe(false);
  for (const failure of ['no_connection', 'conversation_limit', 'rate_limited', 'other'] as const) {
    expect(canTryAgain(failure)).toBe(true);
  }
});

test('a queued text keeps its client id and waits per conversation; it goes once with it', async () => {
  const outbox = box();
  const send = jest.fn(async () => ({}) as never);
  registerChatSender(outbox, { send } as unknown as ThreadCalls);
  const item = queueChatMessage(
    CID,
    {
      clientMsgId: KEY,
      body: 'Hi',
      replyTo: '0190f0f0-0000-7000-8000-00000000d001',
      effectKey: 'hearts',
    },
    outbox,
  );
  expect(item).toMatchObject({ id: KEY, kind: CHAT_MESSAGE_KIND });
  expect(queuedChatMessages(CID, outbox)).toHaveLength(1);
  expect(queuedChatMessages(OTHER_CID, outbox)).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
  await outbox.flush();
  await outbox.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(CID, {
    clientMsgId: KEY,
    body: 'Hi',
    replyTo: '0190f0f0-0000-7000-8000-00000000d001',
    effectKey: 'hearts',
  });
});

test('online, queueing sends at once; a reply or effect left out is sent as none', async () => {
  useNetworkStore.setState({ online: true });
  const outbox = box();
  const send = jest.fn(async () => ({}) as never);
  registerChatSender(outbox, { send } as unknown as ThreadCalls);
  queueChatMessage(CID, { clientMsgId: KEY, body: 'Hi', replyTo: null }, outbox);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(send).toHaveBeenCalledWith(CID, {
    clientMsgId: KEY,
    body: 'Hi',
    replyTo: null,
    effectKey: null,
  });
});

test('refused for good: kept for the member with the error until retried or deleted', async () => {
  const outbox = box();
  const refusal = problem('validation', 422);
  const send = jest.fn(async () => {
    throw refusal;
  });
  registerChatSender(outbox, { send } as unknown as ThreadCalls);
  queueChatMessage(CID, { clientMsgId: KEY, body: 'Hi', replyTo: null }, outbox);
  await outbox.flush();
  expect(useChatOutboxStore.getState().dropped).toEqual([
    {
      conversationId: CID,
      text: { clientMsgId: KEY, body: 'Hi', replyTo: null, effectKey: null },
      error: refusal,
    },
  ]);
  forgetDropped(KEY);
  expect(useChatOutboxStore.getState().dropped).toEqual([]);
});
