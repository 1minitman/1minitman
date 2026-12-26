import { renderHook } from '@testing-library/react-native';
import { noteBlocked, noteUnblocked } from './safety';
import { useLeaveIfBlocked } from './use-leave-if-blocked';

// P-1044: another member's screen leaves once they are blocked here.
const mockRouter = { back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  // In focus: the effect runs at once.
  useFocusEffect: (effect: () => void) => effect(),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

const THEM = '0190f0f0-0000-7000-8000-0000000000c1';

beforeEach(() => {
  mockRouter.back.mockReset();
  noteUnblocked(THEM);
});

test('blocked here: the screen goes back', async () => {
  noteBlocked(THEM);
  await renderHook(() => useLeaveIfBlocked(THEM));
  expect(mockRouter.back).toHaveBeenCalledTimes(1);
});

test('not blocked, or not known yet: it stays', async () => {
  await renderHook(() => useLeaveIfBlocked(THEM));
  await renderHook(() => useLeaveIfBlocked(null));
  expect(mockRouter.back).not.toHaveBeenCalled();
});
