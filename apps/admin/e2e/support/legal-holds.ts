import { problem, type FakeConsole } from './console-api';

// A36's Legal holds tab (P-1376) on the fake API: a few made-up holds, read and filtered as
// MOD-16-API-05a answers them, and the three requests (place, release, new review date) accepted
// as approval requests (202). A review date that is not in the future is 422 on `review_at`, as the
// API refuses it (here: any date in 2099); a release of a hold that is neither live nor an expired placement is 409.

export const LIVE_HOLD = '0191a2b3-c4d5-7e6f-8a9b-9d0000000001';
export const WAITING_HOLD = '0191a2b3-c4d5-7e6f-8a9b-9d0000000002';
export const EXPIRED_HOLD = '0191a2b3-c4d5-7e6f-8a9b-9d0000000003';
export const RELEASED_HOLD = '0191a2b3-c4d5-7e6f-8a9b-9d0000000004';
export const HELD_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-9d00000000a1';
export const INCIDENT = '0191a2b3-c4d5-7e6f-8a9b-9d00000000b1';
export const PLACE_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-9d00000000f1';
export const RELEASE_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-9d00000000f2';
export const REVIEW_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-9d00000000f3';

export const LONG_REASON =
  'Regulator inquiry into a reported account; keep every record until the inquiry closes.\n' +
  'Second line with the case notes that only the hold page shows.';

type Hold = Record<string, unknown> & { id: string; status: string; review_at: string };

const hold = (over: Partial<Hold> & Pick<Hold, 'id'>): Hold => ({
  public_ref: 'LH-001',
  scope_kind: 'user',
  scope_id: HELD_MEMBER,
  status: 'live',
  approval_expired: false,
  reason: LONG_REASON,
  reference: 'CASE-77',
  requested_by: '00000000-0000-4000-8000-000000000001',
  approval_id: '0191a2b3-c4d5-7e6f-8a9b-9d00000000e1',
  placed_at: '2026-12-01T10:00:00.000Z',
  review_at: '2027-06-01T00:00:00.000Z',
  released_at: null,
  released_by: null,
  release_note: null,
  ...over,
});

const accepted = (approvalId: string) => ({
  status: 202,
  json: {
    approval_id: approvalId,
    status: 'pending',
    expires_at: '2027-01-02T10:00:00.000Z',
  },
});

/**
 * The API's own check, as the spec drives it: the page's clock is fixed on 31 Dec 2026, and a date
 * in 2099 stands for one the API refuses although the page let it through (its 422 by field).
 */
const reviewInFuture = (value: unknown) =>
  typeof value === 'string' && value >= '2027-01-01' && !value.startsWith('2099');

export const answerLegalHolds = (console: FakeConsole) => {
  const holds: Hold[] = [
    hold({ id: LIVE_HOLD }),
    hold({
      id: WAITING_HOLD,
      public_ref: 'LH-002',
      scope_kind: 'security_incident',
      scope_id: INCIDENT,
      status: 'pending_approval',
      reason: 'Incident under review',
      reference: null,
      review_at: '2026-12-01T00:00:00.000Z',
    }),
    hold({
      id: EXPIRED_HOLD,
      public_ref: 'LH-003',
      scope_kind: 'report',
      status: 'pending_approval',
      approval_expired: true,
      reason: 'Report evidence',
    }),
    hold({
      id: RELEASED_HOLD,
      public_ref: 'LH-004',
      status: 'released',
      reason: 'Old order',
      released_at: '2026-12-20T10:00:00.000Z',
      released_by: '00000000-0000-4000-8000-0000000000a1',
      release_note: 'Order lifted',
    }),
  ];

  console.answer('GET /admin/v1/privacy/legal-holds', (_body, _state, _path, query) => {
    const status = query.get('status');
    const scopeKind = query.get('scope_kind');
    const scopeId = query.get('scope_id');
    const due = query.get('review_due') === 'true';
    const items = holds.filter(
      (item) =>
        (status === null || item.status === status) &&
        (scopeKind === null || item.scope_kind === scopeKind) &&
        (scopeId === null || item.scope_id === scopeId) &&
        (!due ||
          ((item.status === 'live' || item.status === 'pending_approval') &&
            Date.parse(item.review_at) <= Date.parse('2026-12-31T00:00:00Z'))),
    );
    return {
      status: 200,
      json: { items, next_cursor: null, prev_cursor: null, has_more: false },
    };
  });
  for (const item of holds) {
    console.answer(`GET /admin/v1/privacy/legal-holds/${item.id}`, () => ({
      status: 200,
      json: item,
    }));
    console.answer(`PATCH /admin/v1/privacy/legal-holds/${item.id}`, () =>
      item.status === 'live' || (item.status === 'pending_approval' && item.approval_expired)
        ? accepted(RELEASE_APPROVAL)
        : problem(409, 'illegal_state'),
    );
    console.answer(`POST /admin/v1/privacy/legal-holds/${item.id}/review-date`, (body) => {
      if (item.status !== 'live') return problem(409, 'illegal_state');
      const { review_at: reviewAt } = body as { review_at: unknown };
      return reviewInFuture(reviewAt)
        ? accepted(REVIEW_APPROVAL)
        : problem(422, 'validation', {
            errors: [{ path: 'review_at', code: 'out_of_range', message: 'Must be in the future' }],
          });
    });
  }
  console.answer('POST /admin/v1/privacy/legal-holds', (body) => {
    const { review_at: reviewAt } = body as { review_at: unknown };
    return reviewInFuture(reviewAt)
      ? accepted(PLACE_APPROVAL)
      : problem(422, 'validation', {
          errors: [{ path: 'review_at', code: 'out_of_range', message: 'Must be in the future' }],
        });
  });
  return { holds };
};
