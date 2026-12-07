import NetInfo from '@react-native-community/netinfo';
import { useCallback, useEffect, useRef, useState } from 'react';
import { clientError, toAppError, type AppError } from './errors';
import { isOnline, useNetworkStore } from './network';

/**
 * What the app does between the splash (A0) and its first screen. This task builds the frame
 * only: it checks that the phone has a connection and then runs the steps other modules add.
 * The start-up call itself (`GET /v1/config`: version gate, maintenance, language) belongs to
 * MOD-02, which registers it here; nothing in this file calls the API.
 */
export type BootstrapStep = () => Promise<void>;

const steps: BootstrapStep[] = [];

/** Adds a start-up step. Steps run in the order they were added. Returns its removal. */
export const registerBootstrapStep = (step: BootstrapStep): (() => void) => {
  steps.push(step);
  return () => {
    const at = steps.indexOf(step);
    if (at >= 0) steps.splice(at, 1);
  };
};

/** Asks the phone again (not the last cached answer), so "Try again" means what it says. */
export const runBootstrap = async (): Promise<void> => {
  const state = await NetInfo.refresh();
  const online = isOnline(state);
  useNetworkStore.setState({ online });
  if (!online) throw clientError('no_connection');
  for (const step of [...steps]) await step();
};

/** No answer from the network: the offline screen, not an error screen. */
const isOffline = (error: AppError) =>
  error.reason === 'no_connection' || error.reason === 'timeout';

export type BootstrapState =
  | { status: 'loading' }
  | { status: 'offline' }
  | { status: 'ready' }
  | { status: 'failed'; error: AppError };

/** Runs the start-up once when the splash mounts, and again on `retry`. */
export const useBootstrap = (): BootstrapState & { retry: () => void } => {
  const [state, setState] = useState<BootstrapState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    const mine = ++latest.current;
    const settle = (next: BootstrapState) => {
      // A slower, older attempt must not overwrite the answer of a newer one.
      if (latest.current === mine) setState(next);
    };
    runBootstrap().then(
      () => settle({ status: 'ready' }),
      (thrown: unknown) => {
        const error = toAppError(thrown);
        settle(isOffline(error) ? { status: 'offline' } : { status: 'failed', error });
      },
    );
    return () => {
      latest.current += 1;
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((count) => count + 1);
  }, []);

  return { ...state, retry };
};
