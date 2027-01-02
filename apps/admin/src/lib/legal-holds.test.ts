import { describe, expect, it } from 'vitest';
import {
  LEGAL_HOLD_SCOPES,
  LEGAL_HOLD_STATUSES,
  emptyPlaceDraft,
  holdActions,
  holdBadge,
  holdsQueryOf,
  isUuid,
  placeBody,
  placeFieldOf,
  placeProblems,
  privacySearch,
  protecting,
  reasonOk,
  reasonPreview,
  releaseBody,
  reviewAtOf,
  reviewDateBody,
  reviewDateOk,
  reviewOverdue,
  scopeLabel,
  statusLabel,
  todayText,
  tomorrowText,
} from './legal-holds';

// A36 Legal holds (P-1376, TRX-1151): the tab's pure helpers.

const NOW = Date.parse('2026-12-31T15:00:00Z');
const ID = '0191a2b3-c4d5-7e6f-8a9b-9c0000000001';

describe('privacySearch (the URL)', () => {
  it('keeps the known filters and drops the scope id, unknown keys and bad values', () => {
    expect(
      privacySearch({
        status: 'live',
        scope_kind: 'security_incident',
        review_due: 'true',
        scope_id: ID,
        other: 'x',
      }),
    ).toEqual({ status: 'live', scope_kind: 'security_incident', review_due: true });
    expect(privacySearch({ status: 'nope', scope_kind: 3, review_due: 'false' })).toEqual({});
    expect(privacySearch({ review_due: true })).toEqual({ review_due: true });
  });

  it('drops the default tab', () => {
    expect(privacySearch({ tab: 'holds' })).toEqual({});
    expect(privacySearch({ tab: 'nope' })).toEqual({});
    expect(privacySearch({ tab: 'requests' })).toEqual({ tab: 'requests' });
  });

  it('Requests (P-1451) keeps its four filters, never a member', () => {
    expect(
      privacySearch({
        tab: 'requests',
        request_status: 'in_progress',
        request_kind: 'object',
        request_source: 'email',
        request_overdue: 'true',
        user_id: '0191a2b3-c4d5-7e6f-8a9b-c0c0c0c0c0c2',
        status: 'live',
      }),
    ).toEqual({
      tab: 'requests',
      request_status: 'in_progress',
      request_kind: 'object',
      request_source: 'email',
      request_overdue: true,
    });
    expect(
      privacySearch({ tab: 'requests', request_status: 'nope', request_overdue: 'no' }),
    ).toEqual({ tab: 'requests' });
  });

  it('the read tabs (P-1450) keep only their own filter', () => {
    expect(
      privacySearch({ tab: 'exports', export_status: 'held', deletion_status: 'failed' }),
    ).toEqual({ tab: 'exports', export_status: 'held' });
    expect(privacySearch({ tab: 'exports', export_status: 'nope' })).toEqual({ tab: 'exports' });
    expect(privacySearch({ tab: 'consents', consent_kind: 'biometric', status: 'live' })).toEqual({
      tab: 'consents',
      consent_kind: 'biometric',
    });
    expect(privacySearch({ tab: 'consents', consent_kind: 'nope' })).toEqual({ tab: 'consents' });
    expect(privacySearch({ tab: 'retention', status: 'live' })).toEqual({ tab: 'retention' });
    expect(privacySearch({ tab: 'biometrics', export_status: 'held' })).toEqual({
      tab: 'biometrics',
    });
  });

  it('Deletions (P-1418) keeps its own status filter and drops the holds filters', () => {
    expect(
      privacySearch({
        tab: 'deletions',
        deletion_status: 'executed',
        status: 'live',
        scope_kind: 'user',
        review_due: true,
      }),
    ).toEqual({ tab: 'deletions', deletion_status: 'executed' });
    expect(privacySearch({ tab: 'deletions', deletion_status: 'live' })).toEqual({
      tab: 'deletions',
    });
    expect(privacySearch({ deletion_status: 'executed', status: 'live' })).toEqual({
      status: 'live',
    });
  });
});

describe('holdsQueryOf (the API query)', () => {
  it('sends the filters, a valid scope id (lower case) and the cursor', () => {
    expect(
      holdsQueryOf(
        { status: 'pending_approval', scope_kind: 'user', review_due: true },
        ` ${ID.toUpperCase()} `,
        'c1',
      ),
    ).toEqual({
      status: 'pending_approval',
      scope_kind: 'user',
      review_due: 'true',
      scope_id: ID,
      cursor: 'c1',
    });
  });

  it('sends nothing for an empty search or an id that is not one', () => {
    expect(holdsQueryOf({}, undefined, undefined)).toEqual({});
    expect(holdsQueryOf({}, 'not-an-id', undefined)).toEqual({});
  });
});

describe('labels and badges', () => {
  it('every scope and status has words', () => {
    for (const scope of LEGAL_HOLD_SCOPES) expect(scopeLabel(scope)).not.toContain('admin.');
    for (const status of LEGAL_HOLD_STATUSES) expect(statusLabel(status)).not.toContain('admin.');
    expect(scopeLabel('security_incident')).toBe('Security incident');
  });

  it('a live hold is success; a waiting one dashed; an expired placement a warning', () => {
    expect(holdBadge({ status: 'live', approval_expired: false })).toEqual({
      label: 'Live',
      tone: 'success',
    });
    expect(holdBadge({ status: 'pending_approval', approval_expired: false })).toEqual({
      label: 'Waiting for approval',
      form: 'dashed',
    });
    expect(holdBadge({ status: 'pending_approval', approval_expired: true })).toEqual({
      label: 'Approval expired, still protecting',
      tone: 'warning',
    });
    expect(holdBadge({ status: 'released', approval_expired: false }).form).toBe('soft');
    expect(holdBadge({ status: 'rejected', approval_expired: false }).form).toBe('soft');
  });
});

describe('protection, review and actions', () => {
  it('a waiting or live hold protects; a released or rejected one does not', () => {
    expect(protecting({ status: 'live' })).toBe(true);
    expect(protecting({ status: 'pending_approval' })).toBe(true);
    expect(protecting({ status: 'released' })).toBe(false);
    expect(protecting({ status: 'rejected' })).toBe(false);
  });

  it('a protecting hold past its review date is overdue; a released one never', () => {
    const past = '2026-12-30T00:00:00Z';
    expect(reviewOverdue({ status: 'live', review_at: past }, NOW)).toBe(true);
    expect(reviewOverdue({ status: 'live', review_at: '2027-01-30T00:00:00Z' }, NOW)).toBe(false);
    expect(reviewOverdue({ status: 'released', review_at: past }, NOW)).toBe(false);
  });

  it('release: a live hold, or a waiting one whose placement expired; review date: live only', () => {
    expect(holdActions({ status: 'live', approval_expired: false }, true)).toEqual({
      release: true,
      reviewDate: true,
    });
    expect(holdActions({ status: 'pending_approval', approval_expired: true }, true)).toEqual({
      release: true,
      reviewDate: false,
    });
    expect(holdActions({ status: 'pending_approval', approval_expired: false }, true)).toEqual({
      release: false,
      reviewDate: false,
    });
    expect(holdActions({ status: 'released', approval_expired: false }, true)).toEqual({
      release: false,
      reviewDate: false,
    });
    expect(holdActions({ status: 'live', approval_expired: false }, false)).toEqual({
      release: false,
      reviewDate: false,
    });
  });
});

describe('reason and dates', () => {
  it('the list shows a reason’s first line, cut', () => {
    expect(reasonPreview('Court order 12')).toBe('Court order 12');
    expect(reasonPreview('First line\nsecond line')).toBe('First line…');
    expect(reasonPreview('x'.repeat(100), 10)).toBe(`${'x'.repeat(10)}…`);
  });

  it('a reason is 5 to 2,000 characters once trimmed', () => {
    expect(reasonOk('  abcd ')).toBe(false);
    expect(reasonOk('abcde')).toBe(true);
    expect(reasonOk('x'.repeat(2001))).toBe(false);
  });

  it('a review date is a real day after today (UTC), sent as that day’s start', () => {
    expect(todayText(NOW)).toBe('2026-12-31');
    expect(tomorrowText(NOW)).toBe('2027-01-01');
    expect(reviewDateOk('2027-01-01', NOW)).toBe(true);
    expect(reviewDateOk('2026-12-31', NOW)).toBe(false);
    expect(reviewDateOk('2027-02-30', NOW)).toBe(false);
    expect(reviewDateOk('', NOW)).toBe(false);
    expect(reviewAtOf('2027-01-01')).toBe('2027-01-01T00:00:00Z');
    expect(typeof tomorrowText()).toBe('string');
  });

  it('isUuid takes a full id only', () => {
    expect(isUuid(ID)).toBe(true);
    expect(isUuid(ID.slice(1))).toBe(false);
  });
});

describe('request bodies', () => {
  it('a placement: every problem named until the draft is whole', () => {
    expect(placeProblems(emptyPlaceDraft(), NOW)).toEqual(['scope_id', 'reason', 'review_at']);
    const draft = {
      scope_kind: 'security_incident' as const,
      scope_id: ID.toUpperCase(),
      reason: '  Regulator inquiry  ',
      reference: 'x'.repeat(201),
      review_date: '2027-03-01',
    };
    expect(placeProblems(draft, NOW)).toEqual(['reference']);
    const whole = { ...draft, reference: ' REF-9 ' };
    expect(placeProblems(whole, NOW)).toEqual([]);
    expect(placeBody(whole, 'a1')).toEqual({
      scope_kind: 'security_incident',
      scope_id: ID,
      reason: 'Regulator inquiry',
      reference: 'REF-9',
      review_at: '2027-03-01T00:00:00Z',
      approver_id: 'a1',
    });
    expect(placeBody({ ...whole, reference: ' ' })).not.toHaveProperty('reference');
    expect(placeBody(whole)).not.toHaveProperty('approver_id');
  });

  it('a release and a new review date', () => {
    expect(releaseBody(' Case closed ')).toEqual({ release: { note: 'Case closed' } });
    expect(releaseBody('Case closed', 'a1')).toEqual({
      release: { note: 'Case closed' },
      approver_id: 'a1',
    });
    expect(reviewDateBody('2027-04-01', ' Still open ')).toEqual({
      review_at: '2027-04-01T00:00:00Z',
      reason: 'Still open',
    });
    expect(reviewDateBody('2027-04-01', 'Still open', 'a2').approver_id).toBe('a2');
  });

  it('the API’s field paths map onto the form', () => {
    expect(placeFieldOf('review_at')).toBe('review_at');
    expect(placeFieldOf('scope_id')).toBe('scope_id');
    expect(placeFieldOf('approver_id')).toBeUndefined();
  });
});
