import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { UndoToast } from './undo-toast';

// The shared Undo toast (P-0747), with fake timers for the whole file.
jest.useFakeTimers({ now: new Date('2026-12-21T09:00:00.000Z') });

test('Undo works until the deadline; then the toast asks to go, once', async () => {
  const onUndo = jest.fn();
  const onExpire = jest.fn();
  await render(
    <UndoToast
      message="Tunde is blocked"
      undoLabel="Undo"
      until="2026-12-21T09:00:06.000Z"
      onUndo={onUndo}
      onExpire={onExpire}
      testID="toast"
    />,
  );
  await act(async () => jest.advanceTimersByTime(0));
  await act(async () => fireEvent.press(screen.getByTestId('toast.undo')));
  expect(onUndo).toHaveBeenCalledTimes(1);
  await act(async () => jest.advanceTimersByTime(5_999));
  expect(onExpire).not.toHaveBeenCalled();
  await act(async () => jest.advanceTimersByTime(1));
  expect(onExpire).toHaveBeenCalledTimes(1);
});

test('a deadline already past expires at once', async () => {
  const onExpire = jest.fn();
  await render(
    <UndoToast
      message="Gone"
      undoLabel="Undo"
      until="2026-12-21T08:59:00.000Z"
      onUndo={jest.fn()}
      onExpire={onExpire}
      testID="toast"
    />,
  );
  await act(async () => jest.advanceTimersByTime(0));
  expect(onExpire).toHaveBeenCalledTimes(1);
});
