import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import Help from '@/app/help/index';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { helpCalls } from '@/lib/help';
import { useNetworkStore } from '@/lib/network';

// H1's debounced search (P-0718). Fake timers for the whole file (see the RNTL memory note).
jest.useFakeTimers();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };
let mockSlug = 'verify-me';
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ slug: mockSlug }),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
let mockVoted = false;
jest.mock('@/lib/help', () => ({
  ...jest.requireActual('@/lib/help'),
  helpCalls: { categories: jest.fn(), articles: jest.fn(), article: jest.fn() },
  queueFeedback: jest.fn(() => ({ id: 'x' })),
  voteOnce: jest.fn(() => true),
  hasVoted: () => mockVoted,
}));

const calls = jest.mocked(helpCalls);
const SUMMARY = {
  slug: 'verify-me',
  locale: 'en' as const,
  fallback: false,
  category_key: 'verification',
  title: 'How to get verified',
  summary: 'Three steps.',
  is_popular: true,
  last_reviewed_at: null,
};
const ARTICLE = {
  id: '0190f0f0-0000-7000-8000-0000000000e1',
  ...SUMMARY,
  steps: ['Open Settings', { text: 'Tap Verify' }, 42],
  body_md:
    'Read [our page](https://help.example.test/v) or [Settings](D17).\n\n<script>x()</script>Done.',
  cta_label_key: 'help.title',
  cta_deep_link: 'D17-Settings',
  related: ['billing-basics'],
  applies_to_plans: [],
  platforms: ['all' as const],
};
const withQueries = async (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockVoted = false;
  mockSlug = 'verify-me';
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: CONFIG({ contacts: { help: 'help@example.test' } }) });
  calls.categories.mockResolvedValue([
    { key: 'verification', title_key: 'help.title', icon: 'badge', deep_link: null },
  ]);
  calls.articles.mockResolvedValue([SUMMARY]);
  calls.article.mockResolvedValue(ARTICLE);
});

describe('H1 search (P-0718)', () => {
  test('the search box takes at most 100 characters, as the API does (P-1013 M17)', async () => {
    await withQueries(<Help />);
    expect((await screen.findByTestId('help.search')).props.maxLength).toBe(100);
  });

  test('articles that fail while the topics load say so, and Retry reads them again (P-1013 M17)', async () => {
    calls.articles.mockRejectedValueOnce(new Error('offline'));
    await withQueries(<Help />);
    expect(await screen.findByTestId('help.articles.error')).toBeOnTheScreen();
    expect(screen.getByTestId('help.topic.verification')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('help.articles.retry'));
    expect(await screen.findByText('How to get verified')).toBeOnTheScreen();
    expect(screen.queryByTestId('help.articles.error')).toBeNull();
  });

  test('a topic lists its articles; a search is debounced and says when nothing matches', async () => {
    await withQueries(<Help />);
    await fireEvent.press(await screen.findByTestId('help.topic.verification'));
    expect(calls.articles).toHaveBeenLastCalledWith({ locale: 'en', category: 'verification' });
    calls.articles.mockResolvedValue([]);
    await fireEvent.changeText(screen.getByTestId('help.search'), 'refund');
    expect(calls.articles).not.toHaveBeenCalledWith(expect.objectContaining({ q: 'refund' }));
    await act(async () => {
      jest.advanceTimersByTime(350);
    });
    expect(calls.articles).toHaveBeenLastCalledWith({ locale: 'en', q: 'refund' });
    expect(await screen.findByTestId('help.search.empty')).toHaveTextContent(/"refund"/);
  });
});
