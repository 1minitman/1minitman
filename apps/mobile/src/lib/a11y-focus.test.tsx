import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { FOCUS_DELAY_MS, useFocusOnMount, useSheetFocus } from './a11y-focus';

// P-1076 (1MM-STD-03 section 7.4 rule 6): focus moves to a new screen's or sheet's title, and back
// to the opener when the sheet closes.
let send: jest.SpyInstance;
beforeEach(() => {
  jest.useFakeTimers();
  send = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  send.mockRestore();
});

test("a screen's title takes focus once it has settled", async () => {
  const title = { node: 'title' };
  const hook = await renderHook(() => useFocusOnMount<typeof title>());
  (hook.result.current as { current: unknown }).current = title;
  expect(send).not.toHaveBeenCalled();
  await act(async () => jest.advanceTimersByTime(FOCUS_DELAY_MS));
  expect(send).toHaveBeenCalledWith(title, 'focus');
});

test('turned off (a header with no title): nothing moves', async () => {
  await renderHook(() => useFocusOnMount(false));
  await act(async () => jest.advanceTimersByTime(FOCUS_DELAY_MS));
  expect(send).not.toHaveBeenCalled();
});

test('a sheet: its title when it opens, the opener when it closes; nothing on the first render', async () => {
  const title = { node: 'title' };
  const opener = { node: 'opener' };
  const hook = await renderHook(({ open }: { open: boolean }) => useSheetFocus(open), {
    initialProps: { open: false },
  });
  const [titleRef, openerRef] = hook.result.current as unknown as [
    { current: unknown },
    { current: unknown },
  ];
  titleRef.current = title;
  openerRef.current = opener;
  await act(async () => jest.advanceTimersByTime(FOCUS_DELAY_MS));
  expect(send).not.toHaveBeenCalled();
  await hook.rerender({ open: true });
  await act(async () => jest.advanceTimersByTime(FOCUS_DELAY_MS));
  expect(send).toHaveBeenLastCalledWith(title, 'focus');
  await hook.rerender({ open: false });
  await act(async () => jest.advanceTimersByTime(FOCUS_DELAY_MS));
  expect(send).toHaveBeenLastCalledWith(opener, 'focus');
});
