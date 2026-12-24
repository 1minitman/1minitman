import { act, renderHook } from '@testing-library/react-native';
import { COUNT_DEBOUNCE_MS, useLiveCount, type Preferences } from './filters';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// D1·F's live count (P-0732), with fake timers for the whole file.
jest.useFakeTimers();
const PREFS = {
  show_me: 'women',
  age_min: 24,
  age_max: 34,
  max_distance_km: 25,
  intentions: ['long_term'],
} as unknown as Preferences;
const ABOUT = { count: 25, more: false, few: false };

const mount = async (draft: Preferences | null, online: boolean, count: jest.Mock) =>
  renderHook(({ d, o }: { d: Preferences | null; o: boolean }) => useLiveCount(d, o, count), {
    initialProps: { d: draft, o: online },
  });

test('counts once, after the last change has settled', async () => {
  const count = jest.fn(async () => ABOUT);
  const hook = await mount(PREFS, true, count);
  expect(hook.result.current.state).toBe('counting');
  await hook.rerender({ d: { ...PREFS, max_distance_km: 30 }, o: true });
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS - 1));
  expect(count).not.toHaveBeenCalled();
  await act(async () => jest.advanceTimersByTime(1));
  expect(count).toHaveBeenCalledTimes(1);
  expect(count).toHaveBeenCalledWith({ ...PREFS, max_distance_km: 30 });
  expect(hook.result.current).toEqual({ state: 'counted', answer: ABOUT });
});

test('the same fields in a new object are not a change', async () => {
  const count = jest.fn(async () => ABOUT);
  const hook = await mount(PREFS, true, count);
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  await hook.rerender({ d: { ...PREFS }, o: true });
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  expect(count).toHaveBeenCalledTimes(1);
});

test('a failure (429) keeps the last answer, marked stale; offline does not count', async () => {
  const count = jest.fn().mockResolvedValueOnce(ABOUT).mockRejectedValueOnce(new Error('429'));
  const hook = await mount(PREFS, true, count);
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  await hook.rerender({ d: { ...PREFS, age_max: 40 }, o: true });
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  expect(hook.result.current).toEqual({ state: 'stale', last: ABOUT });
  await hook.rerender({ d: { ...PREFS, age_max: 41 }, o: false });
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  expect(count).toHaveBeenCalledTimes(2);
  expect(hook.result.current).toEqual({ state: 'stale', last: ABOUT });
});

test('an invalid draft is never counted', async () => {
  const count = jest.fn(async () => ABOUT);
  const hook = await mount({ ...PREFS, age_min: 40 }, true, count);
  await act(async () => jest.advanceTimersByTime(COUNT_DEBOUNCE_MS));
  expect(count).not.toHaveBeenCalled();
  expect(hook.result.current.state).toBe('stale');
});
