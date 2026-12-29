import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';

/** Renders `ui` with a fresh query cache that never retries (each test answers once). */
export const renderWithQueries = (ui: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

/** An answer as the typed API client gives it: data, or a problem and its status. */
export const answer = (status: number, body?: unknown) =>
  Promise.resolve(
    status < 400
      ? { data: body, error: undefined, response: { ok: true, status } as Response }
      : { data: undefined, error: body, response: { ok: false, status } as Response },
  );

/** A problem document's body (1MM-STD-13 §2.1), as far as the app reads it. */
export const refusal = (status: number, reason: string) =>
  answer(status, { status, reason, title: reason, type: `about:blank#${reason}` });

/**
 * P-1246 (TRX-1020): the browser shows the page (`pageshow`); `persisted` is true when it comes
 * back from the back-forward cache. jsdom may lack `PageTransitionEvent`, so a plain event
 * carries the flag then.
 */
export const pageShow = (persisted: boolean) => {
  const event =
    typeof PageTransitionEvent === 'function'
      ? new PageTransitionEvent('pageshow', { persisted })
      : Object.assign(new Event('pageshow'), { persisted });
  window.dispatchEvent(event);
};
