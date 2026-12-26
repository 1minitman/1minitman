import NetInfo from '@react-native-community/netinfo';
import { useCallback, useEffect, useState } from 'react';
import { BOOTSTRAP_STEPS, type BootstrapStep } from './bootstrap-steps';
import { clientError, toAppError, type AppError } from './errors';
import { isOnline, useNetworkStore } from './network';
import { REQUEST_POLICY } from './policy';
import { StartGated } from './version-gate';

/**
 * What the app does between the splash (A0) and its first screen. This task builds the frame
 * only: it checks that the phone has a connection and then runs the start-up steps, which are
 * listed in `bootstrap-steps.ts`. The start-up call itself (`GET /v1/config`: version gate,
 * maintenance, language) belongs to MOD-02; nothing in this file calls the API.
 */

/**
 * Runs `work` with a signal that ends when `outer` does or when the request timeout passes;
 * the timeout rejects with `timeout`, so a step that never answers cannot hold the splash.
 */
const withLimit = async <T>(
  outer: AbortSignal,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  const stop = () => controller.abort();
  // An attempt already replaced before this step starts tells the step at once (P-1101: the
  // steps start together, so one may start after another has ended the attempt).
  if (outer.aborted) stop();
  outer.addEventListener('abort', stop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(clientError('timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
};

export interface BootstrapOptions {
  steps?: readonly BootstrapStep[];
  /** Ends the run early: a newer attempt replaced it, or the splash went away. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Asks the phone again (not the last cached answer), so "Try again" means what it says. */
export const runBootstrap = async ({
  steps = BOOTSTRAP_STEPS,
  signal = new AbortController().signal,
  timeoutMs = REQUEST_POLICY.timeoutMs,
}: BootstrapOptions = {}): Promise<void> => {
  const state = await withLimit(signal, timeoutMs, () => NetInfo.refresh());
  const online = isOnline(state);
  useNetworkStore.setState({ online });
  if (!online) throw clientError('no_connection');
  if (signal.aborted) return;
  // P-1101 (survey P-1097 item 1d): the steps run side by side, not one after another, so the
  // first screen waits for the slowest call, not for their sum. The launch config call is
  // unsigned on its own client, so a session restored alongside it changes nothing. When several
  // fail, a blocking OB1 state wins, then the first failure in the list's order.
  const settled = await Promise.allSettled(
    steps.map((step) => withLimit(signal, timeoutMs, (limited) => step.run(limited))),
  );
  if (signal.aborted) return;
  const failures = settled.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : [],
  );
  const gated = failures.find((reason) => reason instanceof StartGated);
  if (gated !== undefined) throw gated;
  if (failures.length > 0) throw failures[0];
};

/** No answer from the network: the offline screen, not an error screen. */
const isOffline = (error: AppError) =>
  error.reason === 'no_connection' || error.reason === 'timeout';

export type BootstrapState =
  | { status: 'loading' }
  | { status: 'offline' }
  | { status: 'ready' }
  /** OB1 shows a blocking state (P-0719); `retry` starts again once it clears. */
  | { status: 'gated' }
  | { status: 'failed'; error: AppError };

/** Runs the start-up once when the splash mounts, and again on `retry`. */
export const useBootstrap = (
  steps: readonly BootstrapStep[] = BOOTSTRAP_STEPS,
): BootstrapState & { retry: () => void } => {
  const [state, setState] = useState<BootstrapState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // The list a splash starts with is the list it runs, on every attempt.
  const [listed] = useState(steps);

  useEffect(() => {
    // One controller per attempt: a newer attempt, or leaving the splash, ends the older run,
    // and an answer that still arrives from it is ignored.
    const controller = new AbortController();
    const settle = (next: BootstrapState) => {
      if (!controller.signal.aborted) setState(next);
    };
    runBootstrap({ steps: listed, signal: controller.signal }).then(
      () => settle({ status: 'ready' }),
      (thrown: unknown) => {
        if (thrown instanceof StartGated) {
          settle({ status: 'gated' });
          return;
        }
        const error = toAppError(thrown);
        settle(isOffline(error) ? { status: 'offline' } : { status: 'failed', error });
      },
    );
    return () => controller.abort();
  }, [attempt, listed]);

  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((count) => count + 1);
  }, []);

  return { ...state, retry };
};
