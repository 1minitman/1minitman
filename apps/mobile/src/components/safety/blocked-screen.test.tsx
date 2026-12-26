import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import BlockedAndHidden from '@/app/settings/blocked';
import { discoveryCalls } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { blockCalls, listCalls, noteBlocked, wasBlockedHere } from '@/lib/safety';
import type * as ReactNative from 'react-native';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';

// H5 (P-0751) with mocked calls. Synthetic ids and names.
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
const mockHaptic = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
// The toast as a stand-in with the same ids that records its deadline (P-0783: the deadline is
// what the undo_seconds test reads).
let mockToastUntil: string | null = null;
jest.mock('@/components/undo-toast', () => {
  const { Pressable, Text, View } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    UndoToast: (props: {
      message: string;
      undoLabel: string;
      until: string;
      onUndo: () => void;
      testID: string;
    }) => {
      mockToastUntil = props.until;
      return (
        <View testID={props.testID}>
          <Text testID={`${props.testID}.message`}>{props.message}</Text>
          <Pressable testID={`${props.testID}.undo`} onPress={props.onUndo}>
            <Text>{props.undoLabel}</Text>
          </Pressable>
        </View>
      );
    },
  };
});
jest.mock('@/lib/haptics', () => ({ useHaptic: (kind: string) => () => mockHaptic(kind) }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/safety', () => ({
  ...jest.requireActual('@/lib/safety'),
  blockCalls: { block: jest.fn(), unblock: jest.fn() },
  listCalls: { blocked: jest.fn(), hidden: jest.fn(), unhide: jest.fn() },
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { hide: jest.fn() },
}));

const blocks = jest.mocked(blockCalls);
const lists = jest.mocked(listCalls);
const hide = jest.mocked(discoveryCalls.hide);
const AT = '2026-12-21T09:00:00.000Z';
const id = (n: number) => `0190f0f0-0000-7000-8000-00000000000${n}`;
const page = <T,>(items: T[], cursor: string | null = null) => ({
  items,
  next_cursor: cursor,
  prev_cursor: null,
  has_more: cursor !== null,
});
const blockedOne = (n: number, nickname: string | null) => ({
  block_id: id(n + 5),
  user_id: id(n),
  nickname,
  photo_url: null,
  photo_url_expires_at: null,
  blocked_at: AT,
  undo_until: AT,
});
const hiddenOne = (n: number, nickname: string | null) => ({
  user_id: id(n),
  nickname,
  photo_url: null,
  photo_url_expires_at: null,
  hidden_at: AT,
});

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <BlockedAndHidden />
    </QueryClientProvider>,
  );
};
const press = (testID: string) => act(async () => fireEvent.press(screen.getByTestId(testID)));

beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of [
    blocks.block,
    blocks.unblock,
    lists.blocked,
    lists.hidden,
    lists.unhide,
    hide,
  ]) {
    fn.mockReset();
  }
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  lists.blocked.mockResolvedValue(page([blockedOne(1, 'Tunde'), blockedOne(2, null)]));
  lists.hidden.mockResolvedValue(page([hiddenOne(3, 'Amaka')]));
});

test('both lists; each button names the person; someone no longer shown still has one', async () => {
  await show();
  expect(await screen.findByText('Tunde')).toBeOnTheScreen();
  expect(screen.getByTestId(`h5.unblock.${id(1)}`)).toHaveTextContent('Unblock Tunde');
  expect(screen.getByTestId(`h5.unblock.${id(2)}`)).toHaveTextContent(
    'Unblock Someone no longer shown',
  );
  expect(await screen.findByTestId(`h5.unhide.${id(3)}`)).toHaveTextContent('Unhide Amaka');
});

test('Unblock goes at once; Undo blocks again from the list (blocked_list), with selection', async () => {
  blocks.unblock.mockResolvedValue(undefined);
  blocks.block.mockResolvedValue({ id: id(9), undo_until: AT });
  // Read again after the unblock, the server no longer lists Tunde.
  lists.blocked.mockReset();
  lists.blocked
    .mockResolvedValueOnce(page([blockedOne(1, 'Tunde'), blockedOne(2, null)]))
    .mockResolvedValue(page([blockedOne(2, null)]));
  // Blocked from H4 earlier this session: D4 closed for Tunde until now (P-0981).
  noteBlocked(id(1));
  await show();
  await press((await screen.findByTestId(`h5.unblock.${id(1)}`)).props.testID);
  expect(blocks.unblock).toHaveBeenCalledWith(id(6));
  expect(wasBlockedHere(id(1))).toBe(false);
  expect(screen.queryByText('Tunde')).toBeNull();
  expect(screen.getByTestId('h5.toast.message')).toHaveTextContent('Tunde is unblocked');
  await press('h5.toast.undo');
  expect(blocks.block).toHaveBeenCalledWith(id(1), 'blocked_list');
  expect(wasBlockedHere(id(1))).toBe(true);
  expect(mockHaptic).toHaveBeenCalledWith('selection');
  expect(screen.queryByTestId('h5.toast')).toBeNull();
});

test('Unhide goes at once; Undo hides again', async () => {
  lists.unhide.mockResolvedValue(undefined);
  hide.mockResolvedValue(undefined);
  await show();
  await press((await screen.findByTestId(`h5.unhide.${id(3)}`)).props.testID);
  expect(lists.unhide).toHaveBeenCalledWith(id(3));
  expect(screen.getByTestId('h5.toast.message')).toHaveTextContent(
    'Amaka can show in My Specs again',
  );
  await press('h5.toast.undo');
  expect(hide).toHaveBeenCalledWith(id(3));
});

test('empty lists say so; a further page is read on request', async () => {
  lists.blocked.mockReset();
  lists.blocked
    .mockResolvedValueOnce(page([blockedOne(1, 'Tunde')], 'c2'))
    .mockResolvedValueOnce(page([blockedOne(4, 'Bola')]));
  lists.hidden.mockResolvedValue(page([]));
  await show();
  expect(await screen.findByTestId('h5.hidden.empty')).toHaveTextContent(
    "You haven't hidden anyone.",
  );
  await press((await screen.findByTestId('h5.blocked.more')).props.testID);
  expect(lists.blocked).toHaveBeenLastCalledWith('c2');
  expect(await screen.findByText('Bola')).toBeOnTheScreen();
  expect(screen.queryByTestId('h5.blocked.more')).toBeNull();
});

test('offline: readable, the buttons are off, and it says why', async () => {
  useNetworkStore.setState({ online: false });
  await show();
  const button = await screen.findByTestId(`h5.unblock.${id(1)}`);
  expect(button.props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByTestId('h5.offline')).toBeOnTheScreen();
  await press(`h5.unblock.${id(1)}`);
  expect(blocks.unblock).not.toHaveBeenCalled();
});

test('a list that fails offers a retry; a refused unblock says why and keeps the row', async () => {
  const refusal = new AppError({
    reason: 'internal',
    status: 500,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
  lists.hidden.mockReset();
  lists.hidden.mockRejectedValueOnce(refusal).mockResolvedValueOnce(page([]));
  blocks.unblock.mockRejectedValue(refusal);
  await show();
  await press((await screen.findByTestId('h5.hidden.retry')).props.testID);
  expect(await screen.findByTestId('h5.hidden.empty')).toBeOnTheScreen();
  await press(`h5.unblock.${id(1)}`);
  expect(screen.getByTestId('h5.error')).toBeOnTheScreen();
  expect(screen.getByText('Tunde')).toBeOnTheScreen();
  expect(screen.queryByTestId('h5.toast')).toBeNull();
});

// P-1013 (TRX-789) M10: a 404 means the row is already gone: dropped and read again, no error.
test('an unblock or unhide answered 404 drops the row and reads the list again', async () => {
  const gone = new AppError({
    reason: 'not_found',
    status: 404,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
  blocks.unblock.mockRejectedValue(gone);
  lists.unhide.mockRejectedValue(gone);
  await show();
  await screen.findByTestId(`h5.unhide.${id(3)}`);
  const blockedReads = lists.blocked.mock.calls.length;
  const hiddenReads = lists.hidden.mock.calls.length;
  lists.blocked.mockResolvedValue(page([blockedOne(2, null)]));
  lists.hidden.mockResolvedValue(page([]));

  await press(`h5.unblock.${id(1)}`);
  expect(screen.queryByText('Tunde')).toBeNull();
  expect(lists.blocked.mock.calls.length).toBeGreaterThan(blockedReads);
  await press(`h5.unhide.${id(3)}`);
  expect(screen.queryByText('Amaka')).toBeNull();
  expect(lists.hidden.mock.calls.length).toBeGreaterThan(hiddenReads);
  expect(screen.queryByTestId('h5.error')).toBeNull();
  expect(screen.queryByTestId('h5.toast')).toBeNull();
});

test('the Undo lasts block.undo_seconds from config, not the 6 s default (P-0783)', async () => {
  const NOW = Date.parse('2026-12-21T12:00:00.000Z');
  const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useConfigStore.setState({ config: CONFIG({ config: { 'block.undo_seconds': 9 } }) });
  blocks.unblock.mockResolvedValue(undefined);
  try {
    await show();
    await press((await screen.findByTestId(`h5.unblock.${id(1)}`)).props.testID);
    expect(mockToastUntil).toBe(new Date(NOW + 9_000).toISOString());
  } finally {
    useConfigStore.setState({ config: null });
    now.mockRestore();
  }
});
