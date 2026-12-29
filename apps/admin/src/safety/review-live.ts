import type { QueryClient } from '@tanstack/react-query';
import { REVIEW_STREAM_EVENTS, reviewRefreshOf } from '../lib/review-refresh';

// P-1247 (TRX-1021): A14's case queue and case view, its reports, and A13's media queue and media
// view read again on the admin stream's case events (`case.claimed`, `case.updated`,
// `queue.counts`), so another reviewer's claim or decision shows at once. Each time the stream
// (re)connects they read once: events sent while it was down are not replayed. Their 30-second
// timers and the read on focus stay, because a new case or upload is not announced yet (P-1248).

/** Passes the stream's case events to the review pages' reads (one stream per tab, session watch). */
export const listenForReviewQueues = (
  source: Pick<EventSource, 'addEventListener'>,
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
) => {
  const invalidate = (queryKey: readonly unknown[]) =>
    void queryClient.invalidateQueries({ queryKey });
  source.addEventListener('open', () => {
    invalidate(['safety', 'cases']);
    invalidate(['safety', 'reports']);
    invalidate(['safety', 'media', 'queue']);
  });
  for (const type of REVIEW_STREAM_EVENTS) {
    source.addEventListener(type, (message) => {
      const refresh = reviewRefreshOf(type, (message as MessageEvent<string>).data);
      if (!refresh) return;
      if (refresh.desk === 'safety') {
        invalidate(['safety', 'cases']);
        for (const id of refresh.caseIds) invalidate(['safety', 'case', id]);
        if (refresh.queue === 'report') {
          // A report's row and view show its case's status and claim; the event names the case,
          // not the report, so every open report view reads again.
          invalidate(['safety', 'reports']);
          invalidate(['safety', 'report']);
        }
        return;
      }
      invalidate(['safety', 'media', 'queue']);
      if (refresh.mediaId) invalidate(['safety', 'media', 'detail', refresh.mediaId]);
    });
  }
};
