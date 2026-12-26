import { render } from '@testing-library/react-native';
import { markStarted, resetColdStartForTest, takePendingLink } from '@/lib/cold-start';
import { useSessionStore } from '@/stores/session';
import { ColdStartGuard } from './cold-start-guard';

// P-1045 (TRX-821): the root layout's guard, with the router stood in.
const mockRouter = { replace: jest.fn() };
let mockRoute = { pathname: '/', segments: [] as string[], params: {} as Record<string, string> };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  usePathname: () => mockRoute.pathname,
  useSegments: () => mockRoute.segments,
  useGlobalSearchParams: () => mockRoute.params,
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

const MEMBER = {
  id: '0190a000-0000-7000-8000-000000000216',
  status: 'active' as const,
  onboarding_step: 10,
  onboarding_completed_at: '2026-12-01T00:00:00.000Z',
  locale: 'en' as const,
};

beforeEach(() => {
  mockRouter.replace.mockReset();
  resetColdStartForTest();
  useSessionStore.getState().clear();
});

test('a link before the start-up goes to the entry, which keeps where it pointed', async () => {
  mockRoute = {
    pathname: '/billing/grace',
    segments: ['billing', 'grace'],
    params: { from: 'n1' },
  };
  await render(<ColdStartGuard />);
  expect(mockRouter.replace).toHaveBeenCalledWith('/');
  expect(takePendingLink()).toBe('/billing/grace?from=n1');
});

test('the entry itself is left alone', async () => {
  mockRoute = { pathname: '/', segments: [], params: {} };
  await render(<ColdStartGuard />);
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

test('after the start-up: a signed-in member moves freely', async () => {
  markStarted();
  useSessionStore.getState().setMember(MEMBER);
  mockRoute = { pathname: '/billing', segments: ['billing'], params: {} };
  await render(<ColdStartGuard />);
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

test('after the start-up: signed out on a screen that needs a session goes to the entry, nothing kept', async () => {
  markStarted();
  mockRoute = { pathname: '/settings/security', segments: ['settings', 'security'], params: {} };
  await render(<ColdStartGuard />);
  expect(mockRouter.replace).toHaveBeenCalledWith('/');
  expect(takePendingLink()).toBeNull();
});

test('after the start-up: signed out on sign-in or set-up stays', async () => {
  markStarted();
  mockRoute = { pathname: '/sign-in', segments: ['(auth)', 'sign-in'], params: {} };
  await render(<ColdStartGuard />);
  expect(mockRouter.replace).not.toHaveBeenCalled();
});
