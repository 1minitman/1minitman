import NetInfo from '@react-native-community/netinfo';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { registerBootstrapStep, runBootstrap, useBootstrap } from './bootstrap';
import { clientError } from './errors';
import { useNetworkStore } from './network';

type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
const network = (isConnected: boolean, isInternetReachable: boolean | null = isConnected) =>
  ({ isConnected, isInternetReachable }) as NetState;
const refresh = jest.mocked(NetInfo.refresh);

const added: (() => void)[] = [];
const step = (run: () => Promise<void>) => added.push(registerBootstrapStep(run));

beforeEach(() => {
  useNetworkStore.setState({ online: null });
  refresh.mockResolvedValue(network(true));
});
afterEach(() => {
  added.splice(0).forEach((remove) => remove());
});

describe('runBootstrap', () => {
  it('asks the phone afresh, records the answer and runs the steps in the order they were added', async () => {
    const order: string[] = [];
    step(async () => void order.push('first'));
    step(async () => void order.push('second'));

    await runBootstrap();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(useNetworkStore.getState().online).toBe(true);
    expect(order).toEqual(['first', 'second']);
  });

  it('stops with no_connection before any step when the phone is offline', async () => {
    refresh.mockResolvedValue(network(false));
    const ran = jest.fn(async () => {});
    step(ran);

    await expect(runBootstrap()).rejects.toMatchObject({ reason: 'no_connection' });
    expect(ran).not.toHaveBeenCalled();
    expect(useNetworkStore.getState().online).toBe(false);
  });

  it('does not call a slow reachability check offline', async () => {
    refresh.mockResolvedValue(network(true, null));
    await expect(runBootstrap()).resolves.toBeUndefined();
  });

  it('no longer runs a step that was removed', async () => {
    const ran = jest.fn(async () => {});
    registerBootstrapStep(ran)();
    await runBootstrap();
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('useBootstrap', () => {
  it('is loading, then ready', async () => {
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
  });

  it('is offline with no connection, and ready after a retry once the connection is back', async () => {
    refresh.mockResolvedValue(network(false));
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));

    refresh.mockResolvedValue(network(true));
    await act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stays offline when a retry finds no connection either', async () => {
    refresh.mockResolvedValue(network(false));
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));

    await act(() => hook.result.current.retry());
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));
  });

  it('shows the splash again while a retry runs', async () => {
    refresh.mockResolvedValue(network(false));
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));

    refresh.mockReturnValue(new Promise<NetState>(() => {}));
    await act(() => hook.result.current.retry());
    expect(hook.result.current.status).toBe('loading');
  });

  it('treats a start-up step that timed out as offline', async () => {
    step(() => Promise.reject(clientError('timeout')));
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));
  });

  it('reports any other failure of a step as a failure, not as offline', async () => {
    step(() => Promise.reject(new TypeError('boom')));
    const hook = await renderHook(() => useBootstrap());
    await waitFor(() => expect(hook.result.current.status).toBe('failed'));
    expect(hook.result.current).toMatchObject({ error: { reason: 'bad_response' } });
  });

  it('ignores the answer of an attempt that a newer one replaced', async () => {
    let answerFirst: (state: NetState) => void = () => {};
    refresh.mockReturnValueOnce(new Promise<NetState>((resolve) => (answerFirst = resolve)));
    const hook = await renderHook(() => useBootstrap());

    refresh.mockResolvedValue(network(true));
    await act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));

    await act(async () => answerFirst(network(false)));
    expect(hook.result.current.status).toBe('ready');
  });
});
