import { createMMKV } from 'react-native-mmkv';
import { AppError } from './errors';
import { useNetworkStore } from './network';
import { createOutbox } from './outbox';
import { createKv } from './storage/kv';
import {
  SUPPORT_MESSAGE_KIND,
  chatTicket,
  createSupportCalls,
  queueSupportMessage,
  queuedSupportMessages,
  registerSupportSender,
  useSupportOutboxStore,
  type SupportCalls,
  type SupportClient,
  type SupportTicket,
} from './support';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// H1B chat with support (P-0878): calls, which ticket shows, and the outbox sender.
const TICKET = '0190f0f0-0000-7000-8000-00000000f001';
const MEMBER = '0190f0f0-0000-7000-8000-0000000000m1';
const box = () => {
  const made = createOutbox({ storage: createKv(createMMKV({ id: `support-${Math.random()}` })) });
  made.setMember(MEMBER);
  return made;
};
const ticket = (over: Partial<SupportTicket> = {}): SupportTicket => ({
  id: TICKET,
  public_ref: 'S-1',
  channel: 'in_app_chat',
  status: 'pending_agent',
  topic_key: null,
  help_article_id: null,
  unread: 0,
  created_at: '2026-12-23T10:00:00.000Z',
  updated_at: '2026-12-23T10:00:00.000Z',
  ...over,
});
const message = {
  id: '0190f0f0-0000-7000-8000-00000000f101',
  author_kind: 'member',
  agent_display_name: null,
  body: 'Hello',
  quick_topic: null,
  created_at: '2026-12-23T10:00:00.000Z',
  read_by_member_at: null,
};
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const fakeCalls = () =>
  ({
    tickets: jest.fn(),
    messages: jest.fn(),
    open: jest.fn(async () => ({ ticket: ticket(), reused: false })),
    reply: jest.fn(async () => message),
    read: jest.fn(),
  }) as unknown as jest.Mocked<SupportCalls>;

beforeEach(() => {
  useNetworkStore.setState({ online: true });
  useSupportOutboxStore.setState({ refused: [] });
});

describe('calls (P-0878)', () => {
  test('tickets, messages by cursor, open, reply and read on their paths', async () => {
    const client = {
      GET: jest.fn(async (path: string) => ({
        data: path.endsWith('messages')
          ? { items: [message], next_cursor: null }
          : { items: [ticket()], next_cursor: null },
      })),
      POST: jest.fn(async (path: string) => ({
        data:
          path === '/v1/support/tickets' ? { ticket: ticket(), message, reused: true } : message,
      })),
    };
    const calls = createSupportCalls(client as unknown as SupportClient);
    await expect(calls.tickets()).resolves.toEqual([ticket()]);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/support/tickets');
    await calls.messages(TICKET, 'c2');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/support/tickets/{id}/messages', {
      params: { path: { id: TICKET }, query: { cursor: 'c2' } },
    });
    await calls.messages(TICKET);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/support/tickets/{id}/messages', {
      params: { path: { id: TICKET } },
    });
    await expect(calls.open('k1', 'Hi')).resolves.toEqual({ ticket: ticket(), reused: true });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/support/tickets', {
      body: { client_id: 'k1', body: 'Hi' },
    });
    await calls.reply(TICKET, 'k2', 'Again');
    expect(client.POST).toHaveBeenLastCalledWith('/v1/support/tickets/{id}/messages', {
      params: { path: { id: TICKET } },
      body: { client_id: 'k2', body: 'Again' },
    });
    await calls.read(TICKET);
    expect(client.POST).toHaveBeenLastCalledWith('/v1/support/tickets/{id}/read', {
      params: { path: { id: TICKET } },
    });
  });

  test('the chat shown is the newest in-app chat ticket that is not closed', () => {
    const email = ticket({ id: '0190f0f0-0000-7000-8000-00000000f002', channel: 'email' });
    const closed = ticket({ id: '0190f0f0-0000-7000-8000-00000000f003', status: 'closed' });
    const solved = ticket({ status: 'solved' });
    expect(chatTicket([email, closed, solved])).toEqual(solved);
    expect(chatTicket([closed])).toBeNull();
    expect(chatTicket(undefined)).toBeNull();
  });
});

describe('the outbox sender (P-0878)', () => {
  test('the first message opens the ticket with the item id as client_id; later ones reply', async () => {
    const outbox = box();
    const calls = fakeCalls();
    registerSupportSender(outbox, calls);
    const first = queueSupportMessage(null, '  Hello ', outbox);
    await outbox.flush();
    expect(calls.open).toHaveBeenCalledWith(first!.id, 'Hello');
    const next = queueSupportMessage(TICKET, 'Again', outbox);
    await outbox.flush();
    expect(calls.reply).toHaveBeenCalledWith(TICKET, next!.id, 'Again');
    expect(queuedSupportMessages(outbox)).toEqual([]);
  });

  // P-1193 (TRX-967): a chat opened from H1A names the article on its new ticket.
  test('a first message from a help article opens the ticket with help_article_id', async () => {
    const outbox = box();
    const calls = fakeCalls();
    registerSupportSender(outbox, calls);
    const ARTICLE = '0190f0f0-0000-7000-8000-0000000000e1';
    const first = queueSupportMessage(null, 'It did not help', outbox, ARTICLE);
    await outbox.flush();
    expect(calls.open).toHaveBeenCalledWith(first!.id, 'It did not help', ARTICLE);
    // Onto a ticket that exists, the article is not sent again.
    const next = queueSupportMessage(TICKET, 'Still stuck', outbox, ARTICLE);
    expect(next!.payload).toEqual({ ticket: TICKET, body: 'Still stuck' });
    await outbox.flush();
    expect(calls.reply).toHaveBeenCalledWith(TICKET, next!.id, 'Still stuck');
  });

  test('open sends help_article_id only when there is one', async () => {
    const POST = jest.fn(async () => ({ data: { ticket: ticket(), message, reused: false } }));
    const calls = createSupportCalls({ GET: jest.fn(), POST } as unknown as SupportClient);
    await calls.open('k1', 'Hi', '0190f0f0-0000-7000-8000-0000000000e1');
    expect(POST).toHaveBeenLastCalledWith('/v1/support/tickets', {
      body: {
        client_id: 'k1',
        body: 'Hi',
        help_article_id: '0190f0f0-0000-7000-8000-0000000000e1',
      },
    });
    await calls.open('k2', 'Hi');
    expect(POST).toHaveBeenLastCalledWith('/v1/support/tickets', {
      body: { client_id: 'k2', body: 'Hi' },
    });
    const last = POST.mock.calls.at(-1) as unknown as [string, { body: object }];
    expect(Object.keys(last[1].body)).not.toContain('help_article_id');
  });

  test('a closed ticket: the message opens a new one with the same id', async () => {
    const outbox = box();
    const calls = fakeCalls();
    calls.reply.mockRejectedValue(problem('ticket_closed', 409));
    registerSupportSender(outbox, calls);
    const item = queueSupportMessage(TICKET, 'Still there?', outbox);
    await outbox.flush();
    expect(calls.open).toHaveBeenCalledWith(item!.id, 'Still there?');
    expect(useSupportOutboxStore.getState().refused).toEqual([]);
  });

  test('a 429 keeps the message with its Retry-After and does not hold up other kinds (P-1013 X5)', async () => {
    const outbox = box();
    const calls = fakeCalls();
    calls.reply.mockRejectedValueOnce(
      new AppError({
        reason: 'rate_limited',
        status: 429,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: 15,
      }),
    );
    registerSupportSender(outbox, calls);
    const other = jest.fn(async () => {});
    outbox.registerSender('test.other', { send: other });
    const item = queueSupportMessage(TICKET, 'Hello?', outbox);
    outbox.enqueue('test.other', { a: 1 });
    const result = await outbox.flush();
    expect(result).toMatchObject({ sent: 1, dropped: 0, left: 1 });
    expect(result.retryAt).not.toBeNull();
    expect(other).toHaveBeenCalledTimes(1);
    // Not refused: no failed bubble, still queued for the retry.
    expect(useSupportOutboxStore.getState().refused).toEqual([]);
    expect(queuedSupportMessages(outbox).map((queued) => queued.id)).toEqual([item!.id]);
  });

  test('offline it waits, queued; online it goes once', async () => {
    useNetworkStore.setState({ online: false });
    const outbox = box();
    const calls = fakeCalls();
    registerSupportSender(outbox, calls);
    queueSupportMessage(null, 'Hi', outbox);
    expect(calls.open).not.toHaveBeenCalled();
    expect(queuedSupportMessages(outbox)).toHaveLength(1);
    expect(queuedSupportMessages(outbox)[0]).toMatchObject({
      kind: SUPPORT_MESSAGE_KIND,
      payload: { ticket: '', body: 'Hi' },
    });
    await outbox.flush();
    await outbox.flush();
    expect(calls.open).toHaveBeenCalledTimes(1);
  });

  test('a refusal for good is kept for the member with the reason; other failures stay queued', async () => {
    const outbox = box();
    const calls = fakeCalls();
    const refusal = problem('validation', 422);
    calls.reply.mockRejectedValueOnce(refusal);
    registerSupportSender(outbox, calls);
    const item = queueSupportMessage(TICKET, 'Too much', outbox);
    await outbox.flush();
    expect(useSupportOutboxStore.getState().refused).toEqual([
      { id: item!.id, body: 'Too much', error: refusal },
    ]);
    calls.reply.mockRejectedValueOnce(
      new AppError({
        reason: 'internal',
        status: 500,
        requestId: 'req-2',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    queueSupportMessage(TICKET, 'Again', outbox);
    await outbox.flush();
    expect(queuedSupportMessages(outbox)).toHaveLength(1);
    expect(useSupportOutboxStore.getState().refused).toHaveLength(1);
  });
});
