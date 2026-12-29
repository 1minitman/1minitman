import { CASE_KINDS } from '@1minitman/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  MEDIA_QUEUES,
  REVIEW_POLL_MS,
  reviewLiveFor,
  reviewPollMs,
  reviewRefreshOf,
  SAFETY_QUEUES,
} from '../lib/review-refresh';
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

describe('the queues (P-1247 review)', () => {
  it('A14’s and A13’s queues are case kinds the contract knows (prompts is A13’s tab, not a kind)', () => {
    const kinds: readonly string[] = CASE_KINDS;
    for (const queue of SAFETY_QUEUES) expect(kinds).toContain(queue);
    for (const queue of MEDIA_QUEUES.filter((q) => q !== 'prompts')) expect(kinds).toContain(queue);
    expect(SAFETY_QUEUES.filter((q) => MEDIA_QUEUES.includes(q))).toEqual([]);
  });
});

describe('the timers (P-1248): a 120-second safety poll while live, 30 seconds otherwise', () => {
  it('each list polls by whether it is live; focus reads it again either way', () => {
    expect(REVIEW_POLL_MS).toEqual({ live: 120_000, down: 30_000 });
    expect(reviewPollMs(true)).toBe(120_000);
    expect(reviewPollMs(false)).toBe(30_000);
    expect(CASE_QUEUE_POLL_MS).toBe(30_000);
    expect(REPORT_LIST_POLL_MS).toBe(30_000);
    expect(MEDIA_QUEUE_POLL_MS).toBe(30_000);
    expect(caseQueueQuery({} as never).refetchInterval).toBe(30_000);
    expect(caseQueueQuery({} as never, undefined, true).refetchInterval).toBe(120_000);
    expect(reportListQuery({} as never).refetchInterval).toBe(30_000);
    expect(reportListQuery({} as never, undefined, true).refetchInterval).toBe(120_000);
    expect(caseQueueQuery({} as never, undefined, true).refetchOnWindowFocus).toBe(true);
    const media = (live: boolean) =>
      (mediaQueueQuery({} as never, undefined, live).refetchInterval as (q: unknown) => number)({
        state: { data: { items: [] } },
      });
    expect(media(false)).toBe(30_000);
    expect(media(true)).toBe(120_000);
    // The keys the listener reads are the pages' own.
    expect(caseQueueQuery({} as never).queryKey.slice(0, 2)).toEqual(['safety', 'cases']);
    expect(caseQuery1(CASE).queryKey).toEqual(['safety', 'case', CASE]);
    expect(reportListQuery({} as never).queryKey.slice(0, 2)).toEqual(['safety', 'reports']);
    expect(mediaQueueQuery({} as never).queryKey.slice(0, 3)).toEqual(['safety', 'media', 'queue']);
    expect(mediaDetailQuery(MEDIA).queryKey).toEqual(['safety', 'media', 'detail', MEDIA]);
  });
});

describe('reviewLiveFor', () => {
  type Permissions = Parameters<typeof reviewLiveFor>[1];
  const held = (key: string, scopes: { kind: string; value: string | null }[]) => ({
    key,
    is_sensitive: false,
    requires_reason: false,
    requires_approval: false,
    requires_reauth: false,
    scopes,
  });
  const of = (...list: ReturnType<typeof held>[]) => list as unknown as Permissions;
  const GLOBAL = { kind: 'global', value: null };
  const NG = { kind: 'country', value: 'NG' };
  const GH = { kind: 'country', value: 'GH' };

  it('cases and media: their own permission, in any scope', () => {
    expect(reviewLiveFor('cases', of(held('cases.read', [NG])))).toBe(true);
    expect(reviewLiveFor('cases', of(held('reports.read', [GLOBAL])))).toBe(false);
    expect(reviewLiveFor('media', of(held('media.moderate', [GH])))).toBe(true);
    expect(reviewLiveFor('media', of())).toBe(false);
    expect(reviewLiveFor('cases', undefined)).toBe(false);
  });

  it('reports: only when every report scope is covered by a cases.read scope (their events go there)', () => {
    expect(reviewLiveFor('reports', of(held('reports.read', [NG]), held('cases.read', [NG])))).toBe(
      true,
    );
    expect(
      reviewLiveFor('reports', of(held('reports.read', [NG, GH]), held('cases.read', [GLOBAL]))),
    ).toBe(true);
    expect(
      reviewLiveFor('reports', of(held('reports.read', [NG, GH]), held('cases.read', [NG]))),
    ).toBe(false);
    expect(
      reviewLiveFor('reports', of(held('reports.read', [GLOBAL]), held('cases.read', [NG]))),
    ).toBe(false);
    expect(reviewLiveFor('reports', of(held('reports.read', [NG])))).toBe(false);
    expect(reviewLiveFor('reports', of(held('cases.read', [GLOBAL])))).toBe(false);
  });
});
