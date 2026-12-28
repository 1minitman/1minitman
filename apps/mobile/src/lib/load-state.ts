import type { FetchStatus } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { clientError, toAppError, type AppError } from './errors';

/**
 * P-1167 (TRX-941; P-1127 finding N4): a screen's first load never shows a skeleton forever.
 *
 * Reads wait while the phone is offline (`onlineManager`, `lib/network.ts`), so a screen opened
 * offline with nothing in memory used to show its skeleton until the connection came back, and a
 * load that hung on a poor network did the same. This turns both into the screen's own error
 * state, with its Retry: offline at once ("You're offline…", `no_connection`), and any first load
 * still going after `SKELETON_TIMEOUT_MS` ("This is taking too long…", `timeout`). The query keeps
 * running underneath: when the answer comes (the connection returns, or the slow load ends), the
 * screen shows it without a tap.
 */
export const SKELETON_TIMEOUT_MS = 20_000;

/** The parts of a TanStack query a screen's first load reads. */
export interface LoadingQuery {
  isPending: boolean;
  fetchStatus: FetchStatus;
  error: unknown;
  refetch: () => unknown;
}

export interface LoadState {
  /** Show the skeleton: the first load is under way and has not failed or run long. */
  waiting: boolean;
  /** Show the screen's error state with this, or null. */
  error: AppError | null;
  /** The error state's Retry: loads again, and gives the skeleton its full time again. */
  retry: () => void;
}

export const useLoadState = (query: LoadingQuery, timeoutMs = SKELETON_TIMEOUT_MS): LoadState => {
  const loading = query.isPending && query.error == null;
  // Counts each wait, so Retry restarts the clock even while the query is still pending.
  const [round, setRound] = useState(0);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setLate(true), timeoutMs);
    // A load that ends, or a Retry, starts the next wait from zero.
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [loading, round, timeoutMs]);

  const { refetch } = query;
  const retry = useCallback(() => {
    setRound((n) => n + 1);
    void refetch();
  }, [refetch]);

  let error: AppError | null = null;
  if (query.error != null) error = toAppError(query.error);
  else if (query.isPending && query.fetchStatus === 'paused') error = clientError('no_connection');
  else if (loading && late) error = clientError('timeout');
  return { waiting: loading && error === null, error, retry };
};
