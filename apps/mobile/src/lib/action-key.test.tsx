import { renderHook } from '@testing-library/react-native';
import { refused } from '@/components/sign-up/test-errors';
import { IN_PROGRESS_WAIT_MS, sendKeyed, useKeyedAction } from './action-key';
import { clientError } from './errors';

// P-1168 (TRX-942): one Idempotency-Key per member action, kept on Retry.

const inProgress = () => refused('idempotency_in_progress', { status: 409, retry: 'backoff' });
const keys = () => {
  let n = 0;
  return () => `key-${(n += 1)}`;
};

describe('sendKeyed', () => {
  it('a first try still in progress: waits IN_PROGRESS_WAIT_MS, then once more', async () => {
    const wait = jest.fn(async () => undefined);
    const send = jest.fn().mockRejectedValueOnce(inProgress()).mockResolvedValueOnce('done');
    await expect(sendKeyed(send, wait)).resolves.toBe('done');
    expect(wait).toHaveBeenCalledWith(IN_PROGRESS_WAIT_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('still in progress after the wait: the error goes to the screen, no third try', async () => {
    const wait = jest.fn(async () => undefined);
    const send = jest.fn().mockRejectedValue(inProgress());
    await expect(sendKeyed(send, wait)).rejects.toMatchObject({
      reason: 'idempotency_in_progress',
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('any other failure is not retried here', async () => {
    const wait = jest.fn(async () => undefined);
    const send = jest.fn().mockRejectedValue(clientError('timeout'));
    await expect(sendKeyed(send, wait)).rejects.toMatchObject({ reason: 'timeout' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe('useKeyedAction', () => {
  const setUp = async () => {
    const wait = jest.fn(async () => undefined);
    const { result } = await renderHook(() => useKeyedAction({ newKey: keys(), wait }));
    return { send: result.current, wait };
  };

  it('Retry after a lost answer sends the same key; the in-progress retry too', async () => {
    const { send } = await setUp();
    const call = jest
      .fn()
      .mockRejectedValueOnce(clientError('timeout'))
      .mockRejectedValueOnce(inProgress())
      .mockResolvedValueOnce('accepted');
    await expect(send('accept:r1', call)).rejects.toMatchObject({ reason: 'timeout' });
    await expect(send('accept:r1', call)).resolves.toBe('accepted');
    expect(call.mock.calls).toEqual([['key-1'], ['key-1'], ['key-1']]);
  });

  it('after a success the same action again is a new action with a new key', async () => {
    const { send } = await setUp();
    const call = jest.fn().mockResolvedValue('sent');
    await send('appeal:My side', call);
    await send('appeal:My side', call);
    expect(call.mock.calls).toEqual([['key-1'], ['key-2']]);
  });

  it('another action (another request, decision or text) gets its own key', async () => {
    const { send } = await setUp();
    const call = jest.fn().mockRejectedValue(clientError('timeout'));
    await expect(send('text:s1:Hi', call)).rejects.toBeDefined();
    await expect(send('text:s1:Hi there', call)).rejects.toBeDefined();
    await expect(send('text:s1:Hi there', call)).rejects.toBeDefined();
    expect(call.mock.calls).toEqual([['key-1'], ['key-2'], ['key-2']]);
  });

  it('a refusal keeps the key for Retry; idempotency_key_reused lets it go', async () => {
    const { send } = await setUp();
    const call = jest
      .fn()
      .mockRejectedValueOnce(refused('not_pending', { status: 409, retry: 'refresh' }))
      .mockRejectedValueOnce(refused('idempotency_key_reused', { status: 409, retry: 'never' }))
      .mockResolvedValueOnce('ok');
    await expect(send('decline:r1', call)).rejects.toMatchObject({ reason: 'not_pending' });
    await expect(send('decline:r1', call)).rejects.toMatchObject({
      reason: 'idempotency_key_reused',
    });
    await send('decline:r1', call);
    expect(call.mock.calls).toEqual([['key-1'], ['key-1'], ['key-2']]);
  });
});
