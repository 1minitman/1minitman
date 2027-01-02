import { describe, expect, it } from 'vitest';
import {
  REQUEST_DUE_SOON_MS,
  birthDateOk,
  evidenceListWith,
  requestExtraActions,
  requestActions,
  requestKindLabel,
  requestSla,
  requestSourceLabel,
  requestStatusBadge,
  requestsQueryOf,
  workBody,
} from './privacy-requests';

// A36 Requests (P-1451, TRX-1226): the register's pure helpers.
const ID = '0191a2b3-c4d5-7e6f-8a9b-c0c0c0c0c0c2';

describe('requestsQueryOf', () => {
  it('sends the URL filters, the member from the page (lower case) and the cursor', () => {
    expect(
      requestsQueryOf(
        {
          tab: 'requests',
          request_status: 'open',
          request_kind: 'erase_account',
          request_source: 'web_form',
          request_overdue: true,
        },
        ` ${ID.toUpperCase()} `,
        'c1',
      ),
    ).toEqual({
      status: 'open',
      kind: 'erase_account',
      source: 'web_form',
      overdue: 'true',
      user_id: ID,
      cursor: 'c1',
    });
    expect(requestsQueryOf({ tab: 'requests' }, undefined, undefined)).toEqual({});
  });
});

describe('labels', () => {
  it('words every kind, source and status', () => {
    expect(requestKindLabel('restrict_processing')).toBe('Restrict processing');
    expect(requestKindLabel('erase_sensitive')).toBe('Erase sensitive data');
    expect(requestSourceLabel('admin')).toBe('Logged by staff');
    expect(requestStatusBadge('completed')).toEqual({
      tone: 'success',
      form: 'outline',
      label: 'Completed',
    });
    expect(requestStatusBadge('withdrawn')).toMatchObject({ tone: 'neutral', form: 'soft' });
  });
});

describe('requestSla', () => {
  it('days once two or more away, else hours and minutes', () => {
    expect(requestSla('on-track', 12 * 24 * 60 + 5)).toBe('12 days left');
    expect(requestSla('overdue', 3 * 24 * 60)).toBe('Overdue by 3 days');
    expect(requestSla('due-soon', 20 * 60 + 5)).toBe('Due in 20 h 5 min');
    expect(requestSla('overdue', 45)).toBe('Overdue by 45 min');
    expect(requestSla('on-track', 30 * 60)).toBe('30 h 0 min left');
  });

  it('warns for the last three days', () => {
    expect(REQUEST_DUE_SOON_MS).toBe(3 * 24 * 60 * 60 * 1000);
  });
});

// P-1452 (TRX-1227): what one request offers, and the Work body.
describe('requestActions', () => {
  const base = {
    status: 'open' as const,
    kind: 'access' as const,
    source: 'app' as const,
    identity_verified_at: null,
  };

  it('an app request: every action, no identity step', () => {
    expect(requestActions(base)).toEqual({
      work: true,
      identity: false,
      complete: true,
      completeNeedsIdentity: false,
      reject: true,
      withdraw: true,
    });
  });

  it('a request not made in the app needs its identity before Complete (rule 22)', () => {
    expect(requestActions({ ...base, source: 'email' })).toMatchObject({
      identity: true,
      complete: true,
      completeNeedsIdentity: true,
    });
    expect(
      requestActions({ ...base, source: 'web_form', identity_verified_at: '2026-12-30T10:00:00Z' }),
    ).toMatchObject({ identity: false, completeNeedsIdentity: false });
  });

  it('erase_sensitive is not completed or rejected here', () => {
    expect(requestActions({ ...base, kind: 'erase_sensitive' })).toMatchObject({
      work: true,
      complete: false,
      reject: false,
      withdraw: true,
    });
  });

  it('nothing on a closed request', () => {
    for (const status of ['completed', 'rejected', 'withdrawn'] as const) {
      expect(Object.values(requestActions({ ...base, status })).some(Boolean)).toBe(false);
    }
  });
});

describe('workBody', () => {
  it('moves an open request on, sends changed notes and the identity, with the reason', () => {
    expect(
      workBody(
        { status: 'open', notes: null },
        { notes: ' Called the requester ', identity: true, reason: '  Checked ID  ' },
      ),
    ).toEqual({
      status: 'in_progress',
      notes: 'Called the requester',
      identity_verified: true,
      reason: 'Checked ID',
    });
  });

  it('leaves out an unchanged or empty note and the status once in progress', () => {
    expect(
      workBody(
        { status: 'in_progress', notes: 'Same' },
        { notes: 'Same ', identity: false, reason: 'Nothing new' },
      ),
    ).toEqual({ reason: 'Nothing new' });
  });
});

// P-1458 (TRX-1233): Start export, Rectify birth date and the evidence list.
describe('requestExtraActions', () => {
  const base = {
    status: 'open' as const,
    kind: 'access' as const,
    field: null,
    source: 'app' as const,
    user_id: '0191a2b3-c4d5-7e6f-8a9b-c0c0c0c0c0c2',
    identity_verified_at: null,
    evidence_count: 0,
  };

  it('Start export: an open access or export request naming a member', () => {
    expect(requestExtraActions(base, false).startExport).toBe(true);
    expect(requestExtraActions({ ...base, kind: 'export' }, false).startExport).toBe(true);
    expect(requestExtraActions({ ...base, kind: 'object' }, false).startExport).toBe(false);
    expect(requestExtraActions({ ...base, user_id: null }, false).startExport).toBe(false);
    expect(requestExtraActions({ ...base, status: 'completed' }, false).startExport).toBe(false);
  });

  it('Rectify: privacy.rectify, a birth_date rectify naming a member; waits for identity, then evidence', () => {
    const rectify = { ...base, kind: 'rectify' as const, field: 'birth_date' };
    expect(requestExtraActions(rectify, false).rectify).toBe(false);
    expect(requestExtraActions({ ...rectify, field: 'other' }, true).rectify).toBe(false);
    expect(requestExtraActions(rectify, true)).toMatchObject({
      rectify: true,
      rectifyBlocker: 'evidence',
    });
    expect(requestExtraActions({ ...rectify, source: 'email' }, true).rectifyBlocker).toBe(
      'identity',
    );
    expect(requestExtraActions({ ...rectify, evidence_count: 1 }, true).rectifyBlocker).toBeNull();
  });

  it('the evidence list is edited only while the request is open', () => {
    expect(requestExtraActions(base, false).editEvidence).toBe(true);
    expect(requestExtraActions({ ...base, status: 'withdrawn' }, false).editEvidence).toBe(false);
  });
});

describe('evidenceListWith', () => {
  const files = [
    { id: 'a', listed: true },
    { id: 'b', listed: false },
    { id: 'c', listed: true },
  ];
  it('puts one file on or takes it off, keeping upload order', () => {
    expect(evidenceListWith(files, 'b', true)).toEqual(['a', 'b', 'c']);
    expect(evidenceListWith(files, 'a', false)).toEqual(['c']);
  });
});

describe('birthDateOk', () => {
  const now = Date.parse('2027-01-02T12:00:00Z');
  it('a real date after 1900 and not in the future', () => {
    expect(birthDateOk('1995-06-15', now)).toBe(true);
    expect(birthDateOk('1900-12-31', now)).toBe(false);
    expect(birthDateOk('2027-01-03', now)).toBe(false);
    // P-1479: a day the calendar lacks is refused, not rolled on.
    expect(birthDateOk('2001-02-30', now)).toBe(false);
    expect(birthDateOk('2001-02-29', now)).toBe(false);
    expect(birthDateOk('2000-02-29', now)).toBe(true);
    expect(birthDateOk('1995-6-15', now)).toBe(false);
    expect(birthDateOk('', now)).toBe(false);
  });
});
