import NetInfo from '@react-native-community/netinfo';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { runBootstrap, useBootstrap } from './bootstrap';
import { session } from './auth/session';
import { BOOTSTRAP_STEPS, sessionStep, type BootstrapStep } from './bootstrap-steps';
import { configStep } from './config';
import { clientError } from './errors';
import { useNetworkStore } from './network';
import { StartGated } from './version-gate';

// The session client loads the outbox and Sentry; its own tests cover it (`auth/session.test.ts`).
jest.mock('./auth/session', () => ({ session: { restore: jest.fn(() => Promise.resolve(null)) } }));
// The configuration step has its own tests (`config.test.ts`).
jest.mock('./config', () => ({
  configStep: { name: 'config', run: jest.fn(() => Promise.resolve()) },
}));

type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
const network = (isConnected: boolean, isInternetReachable: boolean | null = isConnected) =>
  ({ isConnected, isInternetReachable }) as NetState;
const refresh = jest.mocked(NetInfo.refresh);

const stepOf = (run: BootstrapStep['run'], name = 'test'): BootstrapStep => ({ name, run });

beforeEach(() => {
  useNetworkStore.setState({ online: null });
  refresh.mockResolvedValue(network(true));
});
afterEach(() => jest.useRealTimers());

describe('runBootstrap', () => {
  it('asks the phone afresh, records the answer and runs every step', async () => {
    const order: string[] = [];
    const steps = [
      stepOf(async () => void order.push('first')),
      stepOf(async () => void order.push('second')),
    ];

    await runBootstrap({ steps });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(useNetworkStore.getState().online).toBe(true);
    expect(order).toEqual(['first', 'second']);
  });

  it('runs the steps side by side: the second starts before the first answers (P-1101)', async () => {
    let releaseFirst: () => void = () => {};
    const second = jest.fn(async () => {});
    const run = runBootstrap({
      steps: [
        stepOf(() => new Promise<void>((resolve) => (releaseFirst = resolve))),
        stepOf(second),
      ],
    });
    await waitFor(() => expect(second).toHaveBeenCalled());
    releaseFirst();
    await expect(run).resolves.toBeUndefined();
  });

  it('a blocking OB1 state wins over another failure, whatever the order (P-1101)', async () => {
    const steps = [
      stepOf(() => Promise.reject(new Error('boom'))),
      stepOf(() => Promise.reject(new StartGated())),
    ];
    await expect(runBootstrap({ steps })).rejects.toBeInstanceOf(StartGated);
  });

  it('with several failures, the first in the list is the one reported (P-1101)', async () => {
    const steps = [
      stepOf(() => Promise.reject(clientError('bad_response'))),
      stepOf(() => Promise.reject(new Error('boom'))),
    ];
    await expect(runBootstrap({ steps })).rejects.toMatchObject({ reason: 'bad_response' });
  });

  it('stops with no_connection before any step when the phone is offline', async () => {
    refresh.mockResolvedValue(network(false));
    const ran = jest.fn(async () => {});

    await expect(runBootstrap({ steps: [stepOf(ran)] })).rejects.toMatchObject({
      reason: 'no_connection',
    });
    expect(ran).not.toHaveBeenCalled();
    expect(useNetworkStore.getState().online).toBe(false);
  });

  it('does not call a slow reachability check offline', async () => {
    refresh.mockResolvedValue(network(true, null));
    await expect(runBootstrap({ steps: [] })).resolves.toBeUndefined();
  });

  it('gives up with timeout on a step that never answers, and tells the step to stop', async () => {
    let seen: AbortSignal | undefined;
    const stuck = stepOf((signal) => {
      seen = signal;
      return new Promise<void>(() => {});
    });

    await expect(runBootstrap({ steps: [stuck], timeoutMs: 20 })).rejects.toMatchObject({
      reason: 'timeout',
    });
    expect(seen?.aborted).toBe(true);
  });

  it('gives up with timeout when the phone never says whether it is connected', async () => {
    refresh.mockReturnValue(new Promise<NetState>(() => {}));
    await expect(runBootstrap({ steps: [], timeoutMs: 20 })).rejects.toMatchObject({
      reason: 'timeout',
    });
  });

  it('once the attempt was replaced, every step is told to stop and no failure is reported', async () => {
    const attempt = new AbortController();
    const seen: AbortSignal[] = [];
    const first = stepOf(async (signal) => {
      seen.push(signal);
      attempt.abort();
    });
    const second = stepOf(async (signal) => {
      seen.push(signal);
      throw new Error('boom');
    });

    await expect(
      runBootstrap({ steps: [first, second], signal: attempt.signal }),
    ).resolves.toBeUndefined();

    expect(seen).toHaveLength(2);
    expect(seen.every((signal) => signal.aborted)).toBe(true);
  });

  it('run with nothing passed in, it checks the connection and runs the listed steps', async () => {
    await expect(runBootstrap()).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(useNetworkStore.getState().online).toBe(true);

    refresh.mockResolvedValue(network(false));
    await expect(runBootstrap()).rejects.toMatchObject({ reason: 'no_connection' });
  });

  it('reads the configuration and restores the session before the first screen', async () => {
    // MOD-02-MOB-01 (P-0714): the config call is unsigned on its own client, so it may run beside
    // the restore (P-1101); listed first, its failure is the one shown when both fail.
    expect(BOOTSTRAP_STEPS).toEqual([configStep, sessionStep]);
    const signal = new AbortController().signal;
    await sessionStep.run(signal);
    expect(session.restore).toHaveBeenCalledWith(signal);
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

    let answer: (state: NetState) => void = () => {};
    refresh.mockReturnValue(new Promise<NetState>((resolve) => (answer = resolve)));
    await act(() => hook.result.current.retry());
    expect(hook.result.current.status).toBe('loading');

    // P-1227: the phone answers before the test ends, so the retry's time limit is cleared.
    await act(async () => answer(network(false)));
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));
  });

  it('treats a start-up step that timed out as offline', async () => {
    const steps = [stepOf(() => Promise.reject(clientError('timeout')))];
    const hook = await renderHook(() => useBootstrap(steps));
    await waitFor(() => expect(hook.result.current.status).toBe('offline'));
  });

  it('reports any other failure of a step as a failure, not as offline', async () => {
    const run = jest.fn<Promise<void>, [AbortSignal]>(() => Promise.reject(new TypeError('boom')));
    const hook = await renderHook(() => useBootstrap([stepOf(run)]));
    await waitFor(() => expect(hook.result.current.status).toBe('failed'));
    expect(hook.result.current).toMatchObject({ error: { reason: 'bad_response' } });

    run.mockResolvedValue();
    await act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
  });

  it('tells a running step to stop when the splash goes away', async () => {
    let seen: AbortSignal | undefined;
    // P-1227: the step never answers but stops when told, as a real step does, so the attempt
    // ends with the splash and its time limit is cleared.
    const stuck = stepOf((signal) => {
      seen = signal;
      return new Promise<void>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(clientError('timeout'))),
      );
    });
    const hook = await renderHook(() => useBootstrap([stuck]));
    await waitFor(() => expect(seen).toBeDefined());

    await hook.unmount();
    expect(seen?.aborted).toBe(true);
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
