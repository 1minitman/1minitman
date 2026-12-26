import { useReduceMotion } from '@1minitman/ui-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, Text } from 'react-native';
import { settingsCalls } from '@/lib/settings';
import { useSessionStore } from '@/stores/session';
import { MemberMotion } from './app-providers';

// P-1077 (1MM-STD-03 section 7.3): the member's `reduce_motion` over the phone's setting.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { settings: jest.fn() },
}));

const MEMBER = {
  id: '0190a000-0000-7000-8000-000000000216',
  status: 'active' as const,
  onboarding_step: 10,
  onboarding_completed_at: '2026-12-01T00:00:00.000Z',
  locale: 'en' as const,
};
const Probe = () => <Text testID="still">{String(useReduceMotion())}</Text>;
const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <MemberMotion>
        <Probe />
      </MemberMotion>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  useSessionStore.getState().clear();
});
afterEach(() => jest.restoreAllMocks());

test('signed in with reduce_motion on: still, though the phone moves', async () => {
  useSessionStore.getState().setMember(MEMBER);
  jest.mocked(settingsCalls.settings).mockResolvedValue({ reduce_motion: true } as never);
  await show();
  await waitFor(() => expect(screen.getByTestId('still')).toHaveTextContent('true'));
});

test('signed in with reduce_motion null: the phone decides', async () => {
  useSessionStore.getState().setMember(MEMBER);
  jest.mocked(settingsCalls.settings).mockResolvedValue({ reduce_motion: null } as never);
  await show();
  await waitFor(() => expect(settingsCalls.settings).toHaveBeenCalled());
  expect(screen.getByTestId('still')).toHaveTextContent('false');
});

test('signed out: the settings are not read, the phone decides', async () => {
  await show();
  expect(settingsCalls.settings).not.toHaveBeenCalled();
  expect(screen.getByTestId('still')).toHaveTextContent('false');
});
