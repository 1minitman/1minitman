import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Maintenance } from './ob1-screen';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

// OB1 maintenance checks on their own (P-0719). Fake timers for the whole file: React keeps the
// timer functions it found when it loaded, so a file must not switch between fake and real ones.
jest.useFakeTimers();

/** An i18n key, as the config names it. */
const GENERAL_LINE = 'ob1.maintenance.body';
const WINDOW = {
  active: true as const,
  kind: 'maintenance' as const,
  read_only: false,
  message_key: GENERAL_LINE,
  until: null,
  status_page_url: null,
};

test('checks with backoff, counts the checks, and goes on when it is over', async () => {
  const check = jest.fn(async () => false);
  const onCleared = jest.fn();
  await render(<Maintenance maintenance={WINDOW} check={check} onCleared={onCleared} />);
  // Let the screen's effects run before the clock is read.
  await act(async () => {
    jest.advanceTimersByTime(0);
  });
  await act(async () => {
    jest.advanceTimersByTime(1999);
  });
  expect(check).not.toHaveBeenCalled();
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(check).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('ob1.checks')).toHaveTextContent(/checked 1x/);
  // The next one 4 s after that.
  await act(async () => {
    jest.advanceTimersByTime(3999);
  });
  expect(check).toHaveBeenCalledTimes(1);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(check).toHaveBeenCalledTimes(2);
  // "Try again" checks at once; this time it is over.
  check.mockResolvedValueOnce(true);
  await fireEvent.press(screen.getByTestId('ob1.retry'));
  expect(onCleared).toHaveBeenCalledTimes(1);
});
