import { createMMKV } from 'react-native-mmkv';
import {
  createHelpCalls,
  FEEDBACK_KIND,
  HELP_VOTED_KEY,
  hasVoted,
  queueFeedback,
  queueOpenedChat,
  registerHelpSenders,
  VOTE_KIND,
  voteOnce,
  type HelpCalls,
} from './help';
import { useNetworkStore } from './network';
import { createOutbox } from './outbox';
import { createKv, kv } from './storage/kv';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// Help & feedback (P-0718): calls, the once-per-device vote, and the outbox senders.
const box = () => {
  const made = createOutbox({ storage: createKv(createMMKV({ id: `help-${Math.random()}` })) });
  made.setMember('0190f0f0-0000-7000-8000-0000000000m1');
  return made;
};

beforeEach(() => {
  kv.remove(HELP_VOTED_KEY);
  useNetworkStore.setState({ online: false });
});

describe('calls (P-0718)', () => {
  test('topics, a search, a topic, popular, an article, a vote, feedback', async () => {
    const GET = jest.fn(async (path: string) => ({
      data: path.endsWith('categories')
        ? { items: [] }
        : path.endsWith('{slug}')
          ? undefined
          : { items: [], next_cursor: null },
    }));
    const POST = jest.fn(async () => ({ data: undefined }));
    const calls = createHelpCalls({ GET, POST });
    await calls.categories('en');
    expect(GET).toHaveBeenLastCalledWith('/v1/help/categories', {
      params: { query: { locale: 'en' } },
    });
    await calls.articles({ locale: 'fr', q: 'badge' });
    expect(GET).toHaveBeenLastCalledWith('/v1/help/articles', {
      params: { query: { locale: 'fr', q: 'badge' } },
    });
    await calls.articles({ locale: 'en', category: 'billing' });
    expect(GET).toHaveBeenLastCalledWith('/v1/help/articles', {
      params: { query: { locale: 'en', category: 'billing' } },
    });
    await calls.articles({ locale: 'en', popular: true });
    expect(GET).toHaveBeenLastCalledWith('/v1/help/articles', {
      params: { query: { locale: 'en', popular: 'true' } },
    });
    await calls.vote('verify-me', 'en', true);
    expect(POST).toHaveBeenLastCalledWith('/v1/help/articles/{slug}/vote', {
      params: { path: { slug: 'verify-me' }, query: { locale: 'en' } },
      body: { helpful: true, opened_chat: false },
    });
    // P-1193: "No → Chat with us".
    await calls.vote('verify-me', 'en', false, true);
    expect(POST).toHaveBeenLastCalledWith('/v1/help/articles/{slug}/vote', {
      params: { path: { slug: 'verify-me' }, query: { locale: 'en' } },
      body: { helpful: false, opened_chat: true },
    });
  });
});

describe('the vote (P-0718)', () => {
  test('once per article on this device, queued', () => {
    const outbox = box();
    expect(hasVoted('a')).toBe(false);
    expect(voteOnce('a', 'en', true, outbox)).toBe(true);
    expect(hasVoted('a')).toBe(true);
    expect(voteOnce('a', 'en', false, outbox)).toBe(false);
    expect(outbox.pending().filter((item) => item.kind === VOTE_KIND)).toHaveLength(1);
  });
});

describe('the senders (P-0718)', () => {
  test('feedback goes with its outbox id as the client id; the vote with its answer', async () => {
    const outbox = box();
    const calls = {
      vote: jest.fn(async () => undefined),
      feedback: jest.fn(async () => undefined),
    } as unknown as HelpCalls;
    registerHelpSenders(outbox, calls);
    const queued = queueFeedback(4, '  Lovely app  ', outbox)!;
    voteOnce('b', 'pcm', false, outbox);
    expect(queued.kind).toBe(FEEDBACK_KIND);
    await outbox.flush();
    expect(calls.feedback).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: queued.id,
        rating: 4,
        text: 'Lovely app',
        screen_code: 'H1',
      }),
    );
    expect(calls.vote).toHaveBeenCalledWith('b', 'pcm', false, false);
  });

  // P-1193 (TRX-967): after "No", Chat with us sends the same No with opened_chat, even once voted.
  test('the opened chat goes as No with opened_chat, and leaves the device vote as it was', async () => {
    const outbox = box();
    const calls = {
      vote: jest.fn(async () => undefined),
      feedback: jest.fn(async () => undefined),
    } as unknown as HelpCalls;
    registerHelpSenders(outbox, calls);
    expect(voteOnce('c', 'fr', false, outbox)).toBe(true);
    expect(queueOpenedChat('c', 'fr', outbox)).toBe(true);
    await outbox.flush();
    expect(calls.vote).toHaveBeenNthCalledWith(1, 'c', 'fr', false, false);
    expect(calls.vote).toHaveBeenNthCalledWith(2, 'c', 'fr', false, true);
    expect(hasVoted('c')).toBe(true);
  });

  test('feedback with no text sends no text', async () => {
    const outbox = box();
    const calls = {
      vote: jest.fn(),
      feedback: jest.fn(async () => undefined),
    } as unknown as HelpCalls;
    registerHelpSenders(outbox, calls);
    queueFeedback(5, '   ', outbox);
    await outbox.flush();
    expect(jest.mocked(calls.feedback).mock.calls[0]![0]).not.toHaveProperty('text');
  });
});
