import { focusManager } from '@tanstack/react-query';
import { AppState } from 'react-native';
import { clientError, errorFromResponse } from './errors';
import { REQUEST_POLICY } from './policy';
import { createQueryClient, retryDelay, shouldRetryQuery, watchAppFocus } from './query-client';
import { reportError } from './sentry';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));

const fromApi = (reason: string, status: number) =>
  errorFromResponse(
    status,
    { type: 't', title: 't', status, instance: '/v1/x', request_id: 'req_12345678', reason },
    null,
  );

describe('shouldRetryQuery', () => {
  it('repeats a backoff-class failure up to three tries in all', () => {
    const error = fromApi('internal', 500);
    expect(shouldRetryQuery(0, error)).toBe(true);
    expect(shouldRetryQuery(1, error)).toBe(true);
    expect(shouldRetryQuery(REQUEST_POLICY.maxTries - 1, error)).toBe(false);
  });

  it('repeats when offline or timed out', () => {
    expect(shouldRetryQuery(0, clientError('no_connection'))).toBe(true);
    expect(shouldRetryQuery(0, clientError('timeout'))).toBe(true);
  });

  it.each([
    ['not_found', 404],
    ['validation', 422],
    ['session_expired', 401],
    ['rate_limited', 429],
    ['precondition_failed', 412],
    ['entitlement', 403],
  ])('never repeats %s', (reason, status) => {
    expect(shouldRetryQuery(0, fromApi(reason, status))).toBe(false);
  });

  it('never repeats a bug in our own code', () => {
    expect(shouldRetryQuery(0, new TypeError('boom'))).toBe(false);
  });
});

describe('retryDelay', () => {
  it('doubles each time, with jitter between half and the whole', () => {
    expect(retryDelay(0, () => 0)).toBe(500);
    expect(retryDelay(0, () => 1)).toBe(1_000);
    expect(retryDelay(1, () => 1)).toBe(2_000);
  });

  it('never waits longer than the ceiling', () => {
    expect(retryDelay(10, () => 1)).toBe(REQUEST_POLICY.maxDelayMs);
  });
});

describe('createQueryClient', () => {
  it('reports a failed query once and never repeats a write on its own', async () => {
    const client = createQueryClient();
    const error = fromApi('not_found', 404);

    await expect(
      client.fetchQuery({ queryKey: ['x'], queryFn: () => Promise.reject(error) }),
    ).rejects.toBe(error);

    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(error);
    expect(client.getDefaultOptions().mutations?.retry).toBe(false);
    client.clear();
  });

  it('reports a failed write', async () => {
    const client = createQueryClient();
    const error = fromApi('internal', 500);
    const mutation = client
      .getMutationCache()
      .build(client, { mutationFn: () => Promise.reject(error) });

    await expect(mutation.execute(undefined)).rejects.toBe(error);
    expect(reportError).toHaveBeenCalledWith(error);
    client.clear();
  });
});

describe('watchAppFocus', () => {
  it('tells the query client when the app is in front, and stops when asked', () => {
    const remove = jest.fn();
    let listener: ((status: 'active' | 'background') => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
      listener = handler as typeof listener;
      return { remove } as unknown as ReturnType<typeof AppState.addEventListener>;
    });
    const setFocused = jest.spyOn(focusManager, 'setFocused');

    const stop = watchAppFocus();
    listener?.('background');
    listener?.('active');
    stop();

    expect(setFocused).toHaveBeenNthCalledWith(1, false);
    expect(setFocused).toHaveBeenNthCalledWith(2, true);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
