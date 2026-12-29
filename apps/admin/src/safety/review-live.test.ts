import { describe, expect, it, vi } from 'vitest';
import { reviewRefreshOf } from '../lib/review-refresh';
import { caseQuery1, caseQueueQuery, CASE_QUEUE_POLL_MS } from './case-queries';
import { mediaDetailQuery, mediaQueueQuery, MEDIA_QUEUE_POLL_MS } from './media-queries';
import { reportListQuery, REPORT_LIST_POLL_MS } from './report-queries';
import { listenForReviewQueues } from './review-live';

// P-1247 (TRX-1021): A14's cases and reports and A13's media queue read again on the admin
// stream's case events, and keep their 30-second timers until new cases are announced (P-1248).

const CASE = '0190a000-0000-7000-8000-000000001247';
const MEDIA = '0190a000-0000-7000-8000-000000001248';
const ADMIN = '0190a000-0000-7000-8000-000000001249';
const message = (type: string, data: unknown) =>
  JSON.stringify({ type, data, at: '2026-12-29T18:00:00.000Z' });

const fakeSource = () => {
  const handlers = new Map<string, ((event: Event) => void)[]>();
  return {
    addEventListener: (type: string, handler: (event: Event) => void) => {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
    emit: (type: string, data?: string) => {
      for (const handler of handlers.get(type) ?? []) handler(new MessageEvent(type, { data }));
    },
  };
};

const listening = () => {
  const source = fakeSource();
  const invalidateQueries = vi.fn(() => Promise.resolve());
  listenForReviewQueues(source as unknown as Pick<EventSource, 'addEventListener'>, {
    invalidateQueries,
  });
  const keys = () =>
    invalidateQueries.mock.calls.map(
      (call) => (call as unknown as [{ queryKey: unknown }])[0].queryKey,
    );
  return { source, invalidateQueries, keys };
};

describe('reviewRefreshOf', () => {
  it('reads A14 and A13 case events; anything else, or malformed, is not theirs', () => {
    expect(
      reviewRefreshOf(
        'case.updated',
        message('case.updated', { queue: 'report', case_ids: [CASE], status: 'decided' }),
      ),
    ).toEqual({ desk: 'safety', queue: 'report', caseIds: [CASE], mediaId: null });
    expect(
      reviewRefreshOf(
        'case.claimed',
        message('case.claimed', {
          queue: 'media_review',
          case_ids: [CASE],
          media_id: MEDIA,
          claimed_by: ADMIN,
        }),
      ),
    ).toEqual({ desk: 'media', queue: 'media_review', caseIds: [CASE], mediaId: MEDIA });
    expect(
      reviewRefreshOf('queue.counts', message('queue.counts', { queue: 'payment_risk' })),
    ).toEqual({ desk: 'safety', queue: 'payment_risk', caseIds: [], mediaId: null });
    // The support inbox's counts and the badge queue are other pages'.
    expect(reviewRefreshOf('queue.counts', message('queue.counts', { queue: 'support' }))).toBe(
      undefined,
    );
    expect(
      reviewRefreshOf('queue.counts', message('queue.counts', { queue: 'badge_review' })),
    ).toBe(undefined);
    expect(reviewRefreshOf('case.updated', 'not json')).toBe(undefined);
    expect(reviewRefreshOf('case.updated', message('case.updated', { queue: 'report' }))).toBe(
      undefined,
    );
    expect(reviewRefreshOf('approval.created', message('approval.created', {}))).toBe(undefined);
  });
});

describe('listenForReviewQueues', () => {
  it('an A14 case event reads the case queue and the case again; a report case, the reports too', () => {
    const { source, keys } = listening();
    source.emit(
      'case.updated',
      message('case.updated', { queue: 'abuse_rule_hit', case_ids: [CASE], status: 'decided' }),
    );
    expect(keys()).toEqual([
      ['safety', 'cases'],
      ['safety', 'case', CASE],
    ]);
    const report = listening();
    report.source.emit(
      'case.claimed',
      message('case.claimed', {
        queue: 'report',
        case_ids: [CASE],
        media_id: null,
        claimed_by: ADMIN,
      }),
    );
    expect(report.keys()).toEqual([
      ['safety', 'cases'],
      ['safety', 'case', CASE],
      ['safety', 'reports'],
      ['safety', 'report'],
    ]);
  });

  it('an A13 event reads the media queue again, and the media it names', () => {
    const { source, keys } = listening();
    source.emit(
      'case.claimed',
      message('case.claimed', {
        queue: 'face_mismatch_review',
        case_ids: [CASE],
        media_id: MEDIA,
        claimed_by: null,
      }),
    );
    source.emit('queue.counts', message('queue.counts', { queue: 'prompts' }));
    expect(keys()).toEqual([
      ['safety', 'media', 'queue'],
      ['safety', 'media', 'detail', MEDIA],
      ['safety', 'media', 'queue'],
    ]);
  });

  it('another page’s event reads nothing here', () => {
    const { source, invalidateQueries } = listening();
    source.emit('queue.counts', message('queue.counts', { queue: 'support' }));
    source.emit('queue.counts', message('queue.counts', { queue: 'badge_review' }));
    source.emit('case.updated', 'garbled');
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('each (re)connect reads the three queues once: events sent while it was down are not replayed', () => {
    const { source, keys } = listening();
    source.emit('open');
    expect(keys()).toEqual([
      ['safety', 'cases'],
      ['safety', 'reports'],
      ['safety', 'media', 'queue'],
    ]);
  });
});

describe('the timers stay (P-1248 announces new cases)', () => {
  it('cases, reports and media still read every 30 seconds, and on focus', () => {
    expect(CASE_QUEUE_POLL_MS).toBe(30_000);
    expect(REPORT_LIST_POLL_MS).toBe(30_000);
    expect(MEDIA_QUEUE_POLL_MS).toBe(30_000);
    expect(caseQueueQuery({} as never).refetchInterval).toBe(CASE_QUEUE_POLL_MS);
    expect(reportListQuery({} as never).refetchInterval).toBe(REPORT_LIST_POLL_MS);
    expect(caseQueueQuery({} as never).refetchOnWindowFocus).toBe(true);
    // The keys the listener reads are the pages' own.
    expect(caseQueueQuery({} as never).queryKey.slice(0, 2)).toEqual(['safety', 'cases']);
    expect(caseQuery1(CASE).queryKey).toEqual(['safety', 'case', CASE]);
    expect(reportListQuery({} as never).queryKey.slice(0, 2)).toEqual(['safety', 'reports']);
    expect(mediaQueueQuery({} as never).queryKey.slice(0, 3)).toEqual(['safety', 'media', 'queue']);
    expect(mediaDetailQuery(MEDIA).queryKey).toEqual(['safety', 'media', 'detail', MEDIA]);
  });
});
