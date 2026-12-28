import { act, renderHook } from '@testing-library/react-native';
import { clientError } from './errors';
import { SKELETON_TIMEOUT_MS, useLoadState, type LoadingQuery } from './load-state';

// P-1167 (TRX-941): a first load never shows a skeleton forever.

const query = (over: Partial<LoadingQuery> = {}): LoadingQuery => ({
  isPending: true,
  fetchStatus: 'fetching',
  error: null,
  refetch: jest.fn(),
  ...over,
});

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('useLoadState', () => {
  it('a first load under way shows the skeleton, with no error', async () => {
    const { result } = await renderHook(() => useLoadState(query()));
    expect(result.current).toMatchObject({ waiting: true, error: null });
  });

  it('offline with nothing loaded (the read waits for the network): the offline error at once', async () => {
    const { result } = await renderHook(() => useLoadState(query({ fetchStatus: 'paused' })));
    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toMatchObject({ reason: 'no_connection' });
  });

  it(`a first load still going after ${SKELETON_TIMEOUT_MS / 1000} s: the timeout error, not the skeleton`, async () => {
    const { result } = await renderHook(() => useLoadState(query()));
    await act(async () => jest.advanceTimersByTime(SKELETON_TIMEOUT_MS - 1));
    expect(result.current.waiting).toBe(true);
    await act(async () => jest.advanceTimersByTime(1));
    expect(result.current).toMatchObject({ waiting: false, error: { reason: 'timeout' } });
  });

  it("the query's own error wins, and loaded data shows neither skeleton nor error", async () => {
    const refused = clientError('bad_response');
    const failed = await renderHook(() =>
      useLoadState(query({ isPending: false, error: refused })),
    );
    expect(failed.result.current).toMatchObject({
      waiting: false,
      error: { reason: 'bad_response' },
    });
    const loaded = await renderHook(() =>
      useLoadState(query({ isPending: false, fetchStatus: 'idle' })),
    );
    expect(loaded.result.current).toMatchObject({ waiting: false, error: null });
  });

  it('when the slow answer comes, the screen shows it without a tap', async () => {
    let current = query();
    const { result, rerender } = await renderHook(() => useLoadState(current));
    await act(async () => jest.advanceTimersByTime(SKELETON_TIMEOUT_MS));
    expect(result.current.error).toMatchObject({ reason: 'timeout' });
    current = query({ isPending: false, fetchStatus: 'idle' });
    await rerender({});
    expect(result.current).toMatchObject({ waiting: false, error: null });
  });

  it('Retry loads again and gives the skeleton its full time again', async () => {
    const refetch = jest.fn();
    const { result } = await renderHook(() => useLoadState(query({ refetch })));
    await act(async () => jest.advanceTimersByTime(SKELETON_TIMEOUT_MS));
    expect(result.current.error).toMatchObject({ reason: 'timeout' });
    await act(async () => result.current.retry());
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ waiting: true, error: null });
    await act(async () => jest.advanceTimersByTime(SKELETON_TIMEOUT_MS - 1));
    expect(result.current.waiting).toBe(true);
    await act(async () => jest.advanceTimersByTime(1));
    expect(result.current.error).toMatchObject({ reason: 'timeout' });
  });
});
