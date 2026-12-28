import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';
import HelpArticle from '@/app/help/[slug]';
import Help from '@/app/help/index';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';
import { helpCalls, queueFeedback, voteOnce } from '@/lib/help';
import { useNetworkStore } from '@/lib/network';
import { useSessionStore } from '@/stores/session';

// H1 and H1A (P-0718) against a stand-in API and router.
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

describe('H1 (P-0718)', () => {
  test('topics and popular articles; an article opens H1A; email uses config', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await withQueries(<Help />);
    expect(await screen.findByTestId('help.topic.verification')).toBeOnTheScreen();
    expect(calls.articles).toHaveBeenCalledWith({ locale: 'en', popular: true });
    await fireEvent.press(await screen.findByTestId('help.article.verify-me'));
    expect(mockRouter.push).toHaveBeenCalledWith('/help/verify-me');
    await fireEvent.press(screen.getByTestId('help.email'));
    expect(open).toHaveBeenCalledWith('mailto:help@example.test');
  });

  test('feedback: a rating is needed, the text is capped at 500, then it is queued', async () => {
    await withQueries(<Help />);
    const send = await screen.findByTestId('help.feedback.send');
    expect(send.props.accessibilityState?.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId('help.rating.4'));
    await fireEvent.changeText(screen.getByTestId('help.feedback.text'), 'x'.repeat(600));
    expect(screen.getByTestId('help.feedback.count')).toHaveTextContent('500 / 500');
    await fireEvent.press(screen.getByTestId('help.feedback.send'));
    expect(queueFeedback).toHaveBeenCalledWith(4, 'x'.repeat(500));
    expect(screen.getByTestId('help.feedback.done')).toHaveTextContent(
      'Thanks. We read every message.',
    );
  });

  test('offline, feedback is kept for later and says so', async () => {
    useNetworkStore.setState({ online: false });
    await withQueries(<Help />);
    await fireEvent.press(await screen.findByTestId('help.rating.2'));
    await fireEvent.press(screen.getByTestId('help.feedback.send'));
    expect(screen.getByTestId('help.feedback.done')).toHaveTextContent(/back online/);
  });

  test('with no help contact in config there is no email button', async () => {
    useConfigStore.setState({ config: CONFIG({ contacts: {} }) });
    await withQueries(<Help />);
    await screen.findByTestId('help.topic.verification');
    expect(screen.queryByTestId('help.email')).toBeNull();
    // Chat with support needs no config (P-0878).
    await fireEvent.press(screen.getByTestId('help.chat'));
    expect(mockRouter.push).toHaveBeenCalledWith('/help/chat');
  });
});

describe('H1 for a suspended or banned member (P-0785)', () => {
  afterEach(() => useSessionStore.getState().clear());
  test('help reads as usual, but no email and no feedback', async () => {
    for (const status of ['suspended', 'banned']) {
      useSessionStore.setState({ member: { id: 'm', status, onboarding_step: 10 } as never });
      await withQueries(<Help />);
      expect(await screen.findByTestId('help.topic.verification')).toBeOnTheScreen();
      expect(screen.queryByTestId('help.contact')).toBeNull();
      expect(screen.queryByTestId('help.feedback')).toBeNull();
      await screen.unmount();
    }
    useSessionStore.setState({
      member: { id: 'm', status: 'active', onboarding_step: 10 } as never,
    });
    await withQueries(<Help />);
    expect(await screen.findByTestId('help.feedback')).toBeOnTheScreen();
    expect(screen.getByTestId('help.contact')).toBeOnTheScreen();
  });
});

describe('H1A (P-0718)', () => {
  test('title, steps (text only), the safe body, the mapped CTA, related, the vote once', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await withQueries(<HelpArticle />);
    expect(await screen.findByTestId('h1a.title')).toHaveTextContent('How to get verified');
    expect(screen.getByTestId('h1a.steps')).toHaveTextContent(/1. Open Settings.*2. Tap Verify/);
    expect(screen.getByTestId('h1a.body')).not.toHaveTextContent(/x\(\)/);
    const links = screen.getAllByTestId('help.link');
    await fireEvent.press(links[0]!);
    expect(open).toHaveBeenCalledWith('https://help.example.test/v');
    await fireEvent.press(links[1]!);
    expect(mockRouter.push).toHaveBeenCalledWith('/settings');
    await fireEvent.press(screen.getByTestId('h1a.cta'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/settings');
    await fireEvent.press(screen.getByTestId('h1a.related.billing-basics'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/help/billing-basics');
    await fireEvent.press(screen.getByTestId('h1a.vote.yes'));
    expect(voteOnce).toHaveBeenCalledWith('verify-me', 'en', true);
    expect(screen.getByTestId('h1a.voted')).toBeOnTheScreen();
  });

  test('a CTA to a screen not built is hidden; an English fallback says so; voted shows thanks', async () => {
    mockVoted = true;
    calls.article.mockResolvedValue({
      ...ARTICLE,
      fallback: true,
      locale: 'en',
      cta_deep_link: 'B0-Get-Badge',
    });
    await withQueries(<HelpArticle />);
    expect(await screen.findByTestId('h1a.fallback')).toBeOnTheScreen();
    expect(screen.queryByTestId('h1a.cta')).toBeNull();
    expect(screen.getByTestId('h1a.voted')).toBeOnTheScreen();
  });

  test('an article no longer there says so', async () => {
    calls.article.mockRejectedValue(
      new AppError({
        reason: 'not_found',
        status: 404,
        requestId: 'r',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      } as never),
    );
    await withQueries(<HelpArticle />);
    expect(await screen.findByTestId('h1a.error')).toHaveTextContent(
      "This article isn't available any more.",
    );
  });
});
