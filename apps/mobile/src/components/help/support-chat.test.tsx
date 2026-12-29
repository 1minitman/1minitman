import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import SupportChat from '@/app/help/chat';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { outbox } from '@/lib/outbox';
import { createEventBus } from '@/lib/realtime/event-bus';
import {
  registerSupportSender,
  supportCalls,
  useSupportOutboxStore,
  type SupportMessage,
  type SupportTicket,
} from '@/lib/support';

// MOD-14-MOB-03 (P-0878): H1B against a stand-in API and socket, with the app's own outbox.
const mockRouter = { push: jest.fn(), back: jest.fn() };
let mockParams: Record<string, string | undefined> = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: jest.fn(),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
const mockError = jest.fn();
jest.mock('@/lib/haptics', () => ({
  useHaptic: jest.fn((kind: string) => (kind === 'error' ? mockError : jest.fn())),
}));
jest.mock('@/lib/support', () => ({
  ...jest.requireActual('@/lib/support'),
  supportCalls: {
    tickets: jest.fn(),
    messages: jest.fn(),
    open: jest.fn(),
    reply: jest.fn(),
    read: jest.fn(),
  },
}));
const mockBus = createEventBus();
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus }),
  useRealtimePoll: () => false,
}));

const calls = jest.mocked(supportCalls);
const MEMBER = '0190f0f0-0000-7000-8000-0000000000m1';
const TICKET = '0190f0f0-0000-7000-8000-00000000f001';
const NOW = Date.parse('2026-12-23T12:00:00.000Z');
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
const msg = (
  n: number,
  author: SupportMessage['author_kind'],
  over: Partial<SupportMessage> = {},
): SupportMessage => ({
  id: `0190f0f0-0000-7000-8000-00000000f1${String(n).padStart(2, '0')}`,
  author_kind: author,
  agent_display_name: author === 'agent' ? 'Tobi' : null,
  body: `Message ${n}`,
  quick_topic: null,
  created_at: new Date(NOW - (100 - n) * 60_000).toISOString(),
  read_by_member_at: null,
  ...over,
});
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
const flush = async () => {
  for (let i = 0; i < 4; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <SupportChat />
    </QueryClientProvider>,
  );
  await flush();
};
const write = async (text: string) => {
  await fireEvent.changeText(screen.getByTestId('h1b-msg'), text);
  await fireEvent.press(screen.getByTestId('h1b.send'));
  await flush();
};

let stopSender: () => void = () => undefined;
afterEach(() => {
  stopSender();
  client?.clear();
});
beforeEach(() => {
  jest.clearAllMocks();
  mockBus.clear();
  mockParams = {};
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  useSupportOutboxStore.setState({ refused: [] });
  outbox.clear();
  outbox.setMember(MEMBER);
  stopSender = registerSupportSender(outbox, calls);
  calls.tickets.mockResolvedValue([ticket()]);
  calls.messages.mockResolvedValue({
    items: [msg(2, 'agent'), msg(1, 'member')],
    next_cursor: null,
  });
  calls.open.mockResolvedValue({ ticket: ticket(), reused: false });
  calls.reply.mockResolvedValue(msg(3, 'member'));
  calls.read.mockResolvedValue();
});

describe('H1B the chat', () => {
  it("shows the chat's messages with who wrote them; the agent by their support-facing name", async () => {
    await open();
    expect(screen.getByTestId('screen.H1B')).toBeOnTheScreen();
    expect(calls.messages).toHaveBeenCalledWith(TICKET, null);
    const reply = screen.getByTestId(`h1b.msg.${msg(2, 'agent').id}`);
    expect(reply).toHaveTextContent(/Tobi/);
    expect(reply).toHaveTextContent(/Message 2/);
    expect(screen.getByTestId(`h1b.msg.${msg(1, 'member').id}`)).toHaveTextContent(/Message 1/);
  });

  it('with no chat yet: the empty state; the first message opens the ticket', async () => {
    calls.tickets.mockResolvedValue([ticket({ status: 'closed' })]);
    await open();
    expect(calls.messages).not.toHaveBeenCalled();
    expect(screen.getByTestId('h1b.empty')).toHaveTextContent(/A person from our team/);
    await write('  Hello there ');
    expect(calls.open).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      'Hello there',
    );
    expect(screen.getByTestId('h1b-msg').props.value).toBe('');
  });

  // P-1193 (TRX-967): opened from H1A's "No → Chat with us".
  it('from a help article: the first message opens the ticket naming the article', async () => {
    const ARTICLE = '0190f0f0-0000-7000-8000-0000000000e1';
    mockParams = { article: ARTICLE };
    calls.tickets.mockResolvedValue([]);
    await open();
    await write('The steps did not work');
    expect(calls.open).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      'The steps did not work',
      ARTICLE,
    );
  });

  it('an article param that is not an id is ignored', async () => {
    mockParams = { article: 'not-an-id' };
    calls.tickets.mockResolvedValue([]);
    await open();
    await write('Hello');
    expect(calls.open).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f-]{36}$/), 'Hello');
  });

  it('from a help article with a chat already open: a reply, no article', async () => {
    mockParams = { article: '0190f0f0-0000-7000-8000-0000000000e1' };
    await open();
    await write('More detail');
    expect(calls.reply).toHaveBeenCalledWith(TICKET, expect.any(String), 'More detail');
    expect(calls.open).not.toHaveBeenCalled();
  });

  it("a message goes on the chat's ticket; sent reads again, with 'we'll notify you'", async () => {
    await open();
    calls.messages.mockResolvedValue({
      items: [msg(3, 'member'), msg(2, 'agent'), msg(1, 'member')],
      next_cursor: null,
    });
    await write('Thanks');
    expect(calls.reply).toHaveBeenCalledWith(TICKET, expect.any(String), 'Thanks');
    expect(screen.getByTestId(`h1b.msg.${msg(3, 'member').id}`)).toBeOnTheScreen();
    expect(screen.getByText(/we'll notify you/)).toBeOnTheScreen();
  });

  it('offline: the message waits, and goes once when back online', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('h1b.offline')).toBeOnTheScreen();
    await write('Later');
    expect(calls.reply).not.toHaveBeenCalled();
    const queued = screen.getByTestId(/^h1b\.queued\./);
    expect(queued).toHaveTextContent(/Waiting to send/);
    await act(async () => useNetworkStore.setState({ online: true }));
    await act(async () => void (await outbox.flush()));
    await flush();
    expect(calls.reply).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(/^h1b\.queued\./)).toBeNull();
  });

  it('a refusal for good: shown with why, the error haptic, Retry and Delete', async () => {
    calls.reply.mockRejectedValueOnce(problem('validation', 422));
    await open();
    await write('Bad one');
    const refused = screen.getByTestId(/^h1b\.refused\./);
    expect(refused).toHaveTextContent(/Bad one/);
    expect(mockError).toHaveBeenCalledTimes(1);
    const id = refused.props.testID.replace('h1b.refused.', '');
    await fireEvent.press(screen.getByTestId(`h1b.resend.${id}`));
    await flush();
    expect(calls.reply).toHaveBeenLastCalledWith(TICKET, expect.not.stringMatching(id), 'Bad one');
    expect(screen.queryByTestId(`h1b.refused.${id}`)).toBeNull();
    calls.reply.mockRejectedValueOnce(problem('validation', 422));
    await write('Another');
    const again = screen.getByTestId(/^h1b\.refused\./);
    await fireEvent.press(
      screen.getByTestId(`h1b.delete.${again.props.testID.replace('h1b.refused.', '')}`),
    );
    expect(screen.queryByTestId(/^h1b\.refused\./)).toBeNull();
  });

  it('the send is off when empty or past 4,000 characters', async () => {
    await open();
    expect(screen.getByTestId('h1b.send')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('h1b-msg'), 'x'.repeat(4001));
    expect(screen.getByTestId('h1b.send')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('h1b-msg'), 'x'.repeat(4000));
    expect(screen.getByTestId('h1b.send')).toBeEnabled();
  });

  it('a solved chat says writing reopens it', async () => {
    calls.tickets.mockResolvedValue([ticket({ status: 'solved' })]);
    await open();
    expect(screen.getByTestId('h1b.solved')).toHaveTextContent(/reopen/);
  });

  it("?ticket= opens that ticket (N30), if it is the member's and not closed", async () => {
    const other = '0190f0f0-0000-7000-8000-00000000f009';
    calls.tickets.mockResolvedValue([ticket(), ticket({ id: other, status: 'solved' })]);
    mockParams = { ticket: other };
    await open();
    expect(calls.messages).toHaveBeenCalledWith(other, null);
  });
});

describe('H1B kept current and read', () => {
  it("an agent's reply on this ticket reads the chat again; another ticket's does not", async () => {
    await open();
    const before = calls.messages.mock.calls.length;
    await act(() =>
      mockBus.emit('support.message.new', {
        ticket_id: '0190f0f0-0000-7000-8000-00000000f009',
        message_id: msg(9, 'agent').id,
        agent_display_name: 'Tobi',
        created_at: '2026-12-23T12:00:00.000Z',
      }),
    );
    await flush();
    expect(calls.messages.mock.calls.length).toBe(before);
    await act(() =>
      mockBus.emit('support.message.new', {
        ticket_id: TICKET,
        message_id: msg(9, 'agent').id,
        agent_display_name: 'Tobi',
        created_at: '2026-12-23T12:00:00.000Z',
      }),
    );
    await flush();
    expect(calls.messages.mock.calls.length).toBeGreaterThan(before);
  });

  it('unread agent replies are marked read once; nothing unread, nothing sent', async () => {
    calls.tickets.mockResolvedValueOnce([ticket({ unread: 1 })]).mockResolvedValue([ticket()]);
    await open();
    expect(calls.read).toHaveBeenCalledTimes(1);
    expect(calls.read).toHaveBeenCalledWith(TICKET);
    await screen.unmount();
    calls.read.mockClear();
    await open();
    expect(calls.read).not.toHaveBeenCalled();
  });

  it("read once per new agent reply: not again on a refetch, nor after the member's own message", async () => {
    // The ticket keeps one unread reply throughout, so only the newest agent reply can move it.
    calls.tickets.mockResolvedValue([ticket({ unread: 1 })]);
    await open();
    expect(calls.read).toHaveBeenCalledTimes(1);
    // A refetch with the same agent reply on top: no second read.
    await act(async () => void (await client.invalidateQueries({ queryKey: ['support'] })));
    await flush();
    expect(calls.read).toHaveBeenCalledTimes(1);
    // The member writes: their message is now the newest, still no read.
    calls.messages.mockResolvedValue({
      items: [msg(3, 'member'), msg(2, 'agent'), msg(1, 'member')],
      next_cursor: null,
    });
    await write('Thanks');
    expect(calls.read).toHaveBeenCalledTimes(1);
    // A new agent reply: one more read.
    calls.messages.mockResolvedValue({
      items: [msg(4, 'agent'), msg(3, 'member'), msg(2, 'agent'), msg(1, 'member')],
      next_cursor: null,
    });
    await act(() =>
      mockBus.emit('support.message.new', {
        ticket_id: TICKET,
        message_id: msg(4, 'agent').id,
        agent_display_name: 'Tobi',
        created_at: '2026-12-23T12:00:00.000Z',
      }),
    );
    await flush();
    expect(calls.read).toHaveBeenCalledTimes(2);
  });

  it('earlier messages load on request', async () => {
    calls.messages.mockImplementation(async (_ticket, cursor) =>
      cursor
        ? { items: [msg(0, 'member', { body: 'Oldest' })], next_cursor: null }
        : { items: [msg(2, 'agent')], next_cursor: 'c2' },
    );
    await open();
    await fireEvent.press(screen.getByTestId('h1b.earlier'));
    await flush();
    expect(calls.messages).toHaveBeenLastCalledWith(TICKET, 'c2');
    expect(screen.getByText('Oldest')).toBeOnTheScreen();
  });

  it('a failed load says why, with Retry', async () => {
    calls.tickets.mockRejectedValueOnce(problem('internal', 500));
    await open();
    expect(screen.getByTestId('h1b.error')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('h1b.retry'));
    await flush();
    expect(screen.queryByTestId('h1b.error')).toBeNull();
  });
});
