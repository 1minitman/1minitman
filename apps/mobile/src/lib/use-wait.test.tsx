import { act, renderHook } from '@testing-library/react-native';
import { errorFromResponse } from './errors';
import { useRetryWait } from './use-wait';

// P-1012 (TRX-788): the wait a refusal asks for, counted down once a second.
const rateLimited = (seconds: number) =>
  errorFromResponse(
    429,
    {
      type: 'tag:1minitman.com,2026:problem:rate_limited',
      title: 'Title',
      status: 429,
      instance: '/v1/thing',
      request_id: 'req_12345678',
      reason: 'rate_limited',
      retry_after_seconds: seconds,
    },
    null,
  );

beforeEach(() => jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') }));
afterEach(() => jest.useRealTimers());

describe('useRetryWait', () => {
  it('waits out a 429 and ends on its own; a refusal with no wait starts none', async () => {
    const { result } = await renderHook(() => useRetryWait());
    expect(result.current.waiting).toBe(false);
    await act(async () => {
      expect(result.current.holdFor(rateLimited(3))).toBe(true);
    });
    expect(result.current).toMatchObject({ waiting: true, secondsLeft: 3 });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(result.current.secondsLeft).toBe(2);
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(result.current).toMatchObject({ waiting: false, secondsLeft: 0 });
    const notFound = errorFromResponse(
      404,
      {
        type: 'tag:1minitman.com,2026:problem:not_found',
        title: 'Title',
        status: 404,
        instance: '/v1/thing',
        request_id: 'req_12345678',
        reason: 'not_found',
      },
      null,
    );
    await act(async () => {
      expect(result.current.holdFor(notFound)).toBe(false);
    });
    expect(result.current.waiting).toBe(false);
  });
});
