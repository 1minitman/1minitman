import { render, screen } from '@testing-library/react-native';
import { useSessionStore } from '@/stores/session';
import { StandingGuard } from './standing-guard';

// The root-level H6 guard (P-0715): deep links included.
const mockRouter = { replace: jest.fn() };
let mockPath = '/spec/0190f0f0-0000-7000-8000-0000000000a9';
jest.mock('expo-router', () => ({ useRouter: () => mockRouter, usePathname: () => mockPath }));

const member = (status: string) =>
  useSessionStore.setState({ member: { id: 'm', status, onboarding_step: 10 } as never });

beforeEach(() => {
  jest.clearAllMocks();
  useSessionStore.getState().clear();
});

test('a suspended or banned member on any other screen goes to H6', async () => {
  for (const status of ['suspended', 'banned']) {
    // Each status on its own: a call left from the other pass must not count (P-0783).
    mockRouter.replace.mockClear();
    member(status);
    mockPath = '/profile/edit';
    await render(<StandingGuard />);
    expect(mockRouter.replace).toHaveBeenCalledTimes(1);
    expect(mockRouter.replace).toHaveBeenCalledWith('/suspended');
    await screen.unmount();
  }
});

test('A0 and H6 themselves are left alone, and so is everyone else', async () => {
  member('suspended');
  for (const path of ['/', '/suspended']) {
    mockPath = path;
    await render(<StandingGuard />);
  }
  member('restricted');
  mockPath = '/profile/edit';
  await render(<StandingGuard />);
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

test('help is open to a suspended or banned member: H1 and an article stay (P-0785)', async () => {
  for (const status of ['suspended', 'banned']) {
    member(status);
    for (const path of ['/help', '/help/how-appeals-work']) {
      mockRouter.replace.mockClear();
      mockPath = path;
      await render(<StandingGuard />);
      expect([status, path, mockRouter.replace.mock.calls.length]).toEqual([status, path, 0]);
      await screen.unmount();
    }
  }
  // Only help: a path that merely starts with the letters still goes to H6.
  member('suspended');
  mockPath = '/helpers';
  await render(<StandingGuard />);
  expect(mockRouter.replace).toHaveBeenCalledWith('/suspended');
});
