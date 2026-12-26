import { MutationCache, QueryCache, QueryClient, focusManager } from '@tanstack/react-query';
import { AppState, type AppStateStatus } from 'react-native';
import { toAppError } from './errors';
import { REQUEST_POLICY } from './policy';
import { freshFor, refetchOnFocus } from './query-families';
import { reportError } from './sentry';

/**
 * Retry by class (1MM-STD-13 section 3). Only `backoff` is repeated automatically, and only for
 * reads: at most `maxTries` tries in all. Every other class needs the person or a newer state.
 */
export const shouldRetryQuery = (failureCount: number, thrown: unknown): boolean =>
  toAppError(thrown).retry === 'backoff' && failureCount < REQUEST_POLICY.maxTries - 1;

/**
 * Exponential backoff with jitter: each wait is drawn between half of the step and the whole of
 * it, so many phones do not retry in step and none retries at once.
 */
export const retryDelay = (attempt: number, random: () => number = Math.random): number => {
  const ceiling = Math.min(REQUEST_POLICY.maxDelayMs, REQUEST_POLICY.baseDelayMs * 2 ** attempt);
  return Math.round(ceiling * (0.5 + random() * 0.5));
};

/**
 * The query client: retry rules in one place, errors reported once, and the cache in memory
 * only (1MM-STD-12 section 3.3). Writes are never repeated automatically here: a write that may
 * be repeated carries an `Idempotency-Key` and is retried by the screen or the outbox.
 */
export const createQueryClient = () =>
  new QueryClient({
    queryCache: new QueryCache({ onError: (thrown) => reportError(thrown) }),
    mutationCache: new MutationCache({ onError: (thrown) => reportError(thrown) }),
    defaultOptions: {
      queries: {
        retry: shouldRetryQuery,
        retryDelay: (attempt) => retryDelay(attempt),
        // P-1102 (TRX-876): freshness and focus refetch by family (`query-families.ts`).
        staleTime: freshFor,
        refetchOnWindowFocus: refetchOnFocus,
      },
      mutations: { retry: false },
    },
  });

/** Refetches stale data when the app returns to the foreground. Returns the stop function. */
export const watchAppFocus = (): (() => void) => {
  const subscription = AppState.addEventListener('change', (status: AppStateStatus) => {
    focusManager.setFocused(status === 'active');
  });
  return () => subscription.remove();
};
