import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Image } from 'expo-image';
import BlockSheet from '@/app/block/[userId]';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import {
  blockCalls,
  clearBlockedHere,
  handOffSheet,
  handedSheet,
  noteUnblocked,
  wasBlockedHere,
} from '@/lib/safety';

// H4 (P-0747) with mocked calls and router. Synthetic ids and names.
const USER = '0190f0f0-0000-7000-8000-0000000000b1';
const mockRouter = { back: jest.fn(), replace: jest.fn(), push: jest.fn() };
let mockParams: Record<string, string | undefined> = {};
const mockHaptic = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/haptics', () => ({ useHaptic: (kind: string) => () => mockHaptic(kind) }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/safety', () => ({
  ...jest.requireActual('@/lib/safety'),
  blockCalls: { block: jest.fn(), unblock: jest.fn() },
}));

jest.mock('expo-image', () => ({
  Image: { clearMemoryCache: jest.fn(), clearDiskCache: jest.fn() },
}));

const calls = jest.mocked(blockCalls);
// Far enough ahead that the toast stays up for the test.
const later = () => new Date(Date.now() + 60_000).toISOString();
const show = async (
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) => {
  await render(
    <QueryClientProvider client={client}>
      <BlockSheet />
    </QueryClientProvider>,
  );
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));
const disabled = (id: string) => screen.getByTestId(id).props.accessibilityState?.disabled;

beforeEach(() => {
  jest.resetAllMocks();
  useNetworkStore.setState({ online: true });
  mockParams = { userId: USER, surface: 'spec_profile' };
  noteUnblocked(USER);
  // The screen that opened H4 hands over the name (P-1045); links are tested below.
  clearBlockedHere();
  handOffSheet(USER, { name: 'Tunde' });
});

test('confirm names the person; Block sends once with the surface and the warning haptic', async () => {
  let finish: (value: { id: string; undo_until: string }) => void = () => undefined;
  calls.block.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await show();
  expect(screen.getByText('Block Tunde?')).toBeOnTheScreen();
  expect(screen.getByTestId('h4.block')).toHaveTextContent('Block Tunde');
  await press('h4.block');
  await press('h4.block');
  expect(calls.block).toHaveBeenCalledTimes(1);
  expect(calls.block).toHaveBeenCalledWith(USER, 'spec_profile');
  expect(mockHaptic).toHaveBeenCalledWith('warning');
  expect(wasBlockedHere(USER)).toBe(false);
  await act(async () => finish({ id: 'b1', undo_until: later() }));
  expect(screen.getByTestId('h4.blocked')).toBeOnTheScreen();
  // D4 beneath reads this once the sheet closes, and goes back to the deck (P-0981).
  expect(wasBlockedHere(USER)).toBe(true);
  expect(screen.getByTestId('h4.toast.message')).toHaveTextContent('Tunde is blocked');
  // H5 (P-0751).
  await press('h4.blockedList');
  expect(mockRouter.replace).toHaveBeenCalledWith('/settings/blocked');
});

test('two presses before a re-render still send once (the in-flight guard)', async () => {
  calls.block.mockReturnValue(new Promise(() => undefined));
  await show();
  // Both presses inside one act: the button has not re-rendered disabled in between.
  await act(async () => {
    fireEvent.press(screen.getByTestId('h4.block'));
    fireEvent.press(screen.getByTestId('h4.block'));
  });
  expect(calls.block).toHaveBeenCalledTimes(1);
});

test('"Block and report" opens H3 with also-block set, in place of the sheet (rule 7)', async () => {
  await show();
  await press('h4.blockAndReport');
  expect(mockRouter.replace).toHaveBeenCalledWith({
    pathname: '/report/[userId]',
    params: { userId: USER, context: 'block_sheet' },
  });
  expect(calls.block).not.toHaveBeenCalled();
});

test('Undo deletes the block, with the selection haptic, and closes the sheet', async () => {
  calls.block.mockResolvedValue({ id: 'b1', undo_until: later() });
  calls.unblock.mockResolvedValue(undefined);
  await show();
  await press('h4.block');
  expect(wasBlockedHere(USER)).toBe(true);
  await press('h4.toast.undo');
  expect(calls.unblock).toHaveBeenCalledWith('b1');
  // Undone: D4 stays on the profile (P-0981).
  expect(wasBlockedHere(USER)).toBe(false);
  expect(mockHaptic).toHaveBeenCalledWith('selection');
  expect(mockRouter.back).toHaveBeenCalled();
});

test('Back to Chats leaves for the Chats tab', async () => {
  calls.block.mockResolvedValue({ id: 'b1', undo_until: later() });
  await show();
  await press('h4.block');
  await press('h4.backToChats');
  expect(mockRouter.replace).toHaveBeenCalledWith('/chats');
});

test('offline: never sent, and it says a connection is needed', async () => {
  useNetworkStore.setState({ online: false });
  await show();
  expect(screen.getByTestId('h4.offline')).toBeOnTheScreen();
  expect(disabled('h4.block')).toBe(true);
  await press('h4.block');
  expect(calls.block).not.toHaveBeenCalled();
});

test('a refusal shows on the sheet, which stays on confirm', async () => {
  calls.block.mockRejectedValue(
    new AppError({
      reason: 'not_found',
      status: 404,
      requestId: 'req-1',
      retry: 'never',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    }),
  );
  await show();
  await press('h4.block');
  expect(screen.getByTestId('h4.error')).toBeOnTheScreen();
  expect(screen.getByTestId('h4.confirm')).toBeOnTheScreen();
  expect(wasBlockedHere(USER)).toBe(false);
});

test('an unknown surface or no person: nothing to block', async () => {
  mockParams = { userId: USER, surface: 'nowhere' };
  await show();
  expect(screen.getByTestId('h4.invalid')).toBeOnTheScreen();
  expect(screen.queryByTestId('h4.block')).toBeNull();
});

test('from a link: its name is ignored, the wording is neutral (P-1045)', async () => {
  clearBlockedHere();
  mockParams = { userId: USER, surface: 'spec_profile', name: 'Someone Else' };
  await show();
  expect(screen.queryByText(/Someone Else/)).toBeNull();
  expect(screen.getByText('Block this person?')).toBeOnTheScreen();
});

test('"Block and report" hands H3 the name and also-block in memory, not in the link (P-1045)', async () => {
  await show();
  await press('h4.blockAndReport');
  expect(handedSheet(USER)).toEqual({ name: 'Tunde', alsoBlock: true });
});

test('blocked: nothing of theirs stays cached, their photos included (P-1044, MOD-09 rule 9)', async () => {
  calls.block.mockResolvedValue({ id: 'b1', undo_until: later() });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['discovery', 'spec', USER], { user_id: USER, nickname: 'Tunde' });
  client.setQueryData(['chats', 'list'], { items: [{ other_user_id: USER }] });
  client.setQueryData(['me'], { id: 'someone-else' });
  await show(client);
  await press('h4.block');
  // Read under their id: gone. Holding them: reset, so a refused refetch shows nothing of theirs.
  expect(client.getQueryCache().find({ queryKey: ['discovery', 'spec', USER] })).toBeUndefined();
  expect(client.getQueryData(['chats', 'list'])).toBeUndefined();
  expect(client.getQueryData(['me'])).toEqual({ id: 'someone-else' });
  expect(Image.clearDiskCache).toHaveBeenCalled();
  expect(Image.clearMemoryCache).toHaveBeenCalled();
});
